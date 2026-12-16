//! Length-prefixed frames, the session envelope and chunking over 512 KiB.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Chrome refuses a host message over 1 MiB.
pub const FRAME_MAX: usize = 1 << 20;
pub const CHUNK_OVER: usize = 512 << 10;
pub const SLICE: usize = 393_216;
pub const WHOLE_MAX: usize = 16 << 20;

fn bad(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what.to_owned())
}
/// One frame, or None when the peer closed cleanly between frames.
pub async fn read<R: AsyncRead + Unpin>(r: &mut R, cap: usize) -> io::Result<Option<Vec<u8>>> {
    let mut len = [0; 4];
    match r.read_exact(&mut len).await {
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        other => other?,
    };
    let n = u32::from_le_bytes(len) as usize;
    if n > cap {
        return Err(bad("frame too large"));
    }
    let mut data = vec![0; n];
    r.read_exact(&mut data).await?;
    Ok(Some(data))
}
pub async fn write<W: AsyncWrite + Unpin>(w: &mut W, data: &[u8], cap: usize) -> io::Result<()> {
    if data.len() > cap {
        return Err(bad("frame too large"));
    }
    let mut buf = Vec::with_capacity(data.len() + 4);
    buf.extend((data.len() as u32).to_le_bytes());
    buf.extend(data);
    w.write_all(&buf).await?;
    w.flush().await
}
pub async fn read_json<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<Option<Value>> {
    match read(r, FRAME_MAX).await? {
        Some(data) => serde_json::from_slice(&data)
            .map(Some)
            .map_err(|_| bad("not JSON")),
        None => Ok(None),
    }
}
pub async fn write_json<W: AsyncWrite + Unpin>(w: &mut W, v: &Value) -> io::Result<()> {
    write(w, v.to_string().as_bytes(), FRAME_MAX).await
}
/// The body itself, or a run of chunk bodies when its JSON exceeds 512 KiB.
pub fn split(body: &Value) -> Vec<Value> {
    let bytes = body.to_string().into_bytes();
    if bytes.len() <= CHUNK_OVER {
        return vec![body.clone()];
    }
    let id = uuid::Uuid::new_v4().to_string();
    let count = bytes.len().div_ceil(SLICE);
    bytes
        .chunks(SLICE)
        .enumerate()
        .map(|(index, s)| json!({"type":"chunk","id":id,"index":index,"count":count,"data":STANDARD.encode(s)}))
        .collect()
}
#[derive(Default)]
pub struct Reassembly {
    id: Option<String>,
    next: u64,
    count: u64,
    data: Vec<u8>,
}
impl Reassembly {
    /// A whole body when one is complete, None inside a run, Err on a gap, a mix or the cap.
    pub fn push(&mut self, body: Value) -> Result<Option<Value>, ()> {
        if body["type"] != "chunk" {
            return if self.id.is_some() {
                Err(())
            } else {
                Ok(Some(body))
            };
        }
        let (Some(id), Some(index), Some(count), Some(data)) = (
            body["id"].as_str(),
            body["index"].as_u64(),
            body["count"].as_u64(),
            body["data"].as_str(),
        ) else {
            return Err(());
        };
        if self.id.is_none() && index == 0 {
            self.id = Some(id.into());
            self.count = count;
            self.next = 0;
            self.data.clear();
        }
        if self.id.as_deref() != Some(id) || index != self.next || count != self.count {
            return Err(());
        }
        let slice = STANDARD.decode(data).map_err(|_| ())?;
        if slice.len() > SLICE || self.data.len() + slice.len() > WHOLE_MAX {
            return Err(());
        }
        self.data.extend(slice);
        self.next += 1;
        if self.next < self.count {
            return Ok(None);
        }
        self.id = None;
        serde_json::from_slice(&std::mem::take(&mut self.data))
            .map(Some)
            .map_err(|_| ())
    }
}
/// The session id plus a strictly increasing seq per direction, starting at 1.
pub struct Envelope {
    pub session: String,
    sent: u64,
    received: u64,
}
impl Envelope {
    pub fn new(session: String) -> Self {
        Self {
            session,
            sent: 0,
            received: 0,
        }
    }
    pub fn wrap(&mut self, body: Value) -> Value {
        self.sent += 1;
        json!({"session":self.session,"seq":self.sent,"body":body})
    }
    pub fn open(&mut self, mut msg: Value) -> Result<Value, ()> {
        if msg["session"] != self.session.as_str() || msg["seq"].as_u64() != Some(self.received + 1)
        {
            return Err(());
        }
        self.received += 1;
        Ok(msg["body"].take())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunks_round_trip_and_cap() {
        let text = "é".repeat(700_000);
        let body = json!({"type":"result","id":"x","result":{"text":text}});
        let parts = split(&body);
        assert!(parts.len() > 1);
        assert!(parts.iter().all(|p| p.to_string().len() < FRAME_MAX));
        let mut r = Reassembly::default();
        let mut out = None;
        for p in parts.clone() {
            out = r.push(p).unwrap();
        }
        assert_eq!(out.unwrap(), body);
        assert_eq!(split(&json!({"type":"heartbeat"})).len(), 1);
        // A gap drops the run.
        let mut r = Reassembly::default();
        r.push(parts[0].clone()).unwrap();
        assert!(r.push(parts[2].clone()).is_err());
        // A plain body inside a run is a gap too.
        let mut r = Reassembly::default();
        r.push(parts[0].clone()).unwrap();
        assert!(r.push(json!({"type":"heartbeat"})).is_err());
        // More than 16 MiB in one run is refused.
        let slice = STANDARD.encode(vec![b'a'; SLICE]);
        let count = WHOLE_MAX.div_ceil(SLICE);
        let mut r = Reassembly::default();
        let mut refused = false;
        for index in 0..count {
            let c = json!({"type":"chunk","id":"big","index":index,"count":count,"data":slice});
            if r.push(c).is_err() {
                refused = true;
                break;
            }
        }
        assert!(refused);
    }
    #[test]
    fn envelope_refuses_replay_gap_and_wrong_session() {
        let mut out = Envelope::new("s".into());
        let mut inn = Envelope::new("s".into());
        let first = out.wrap(json!({"type":"heartbeat"}));
        assert_eq!(inn.open(first.clone()).unwrap()["type"], "heartbeat");
        assert!(inn.open(first).is_err());
        let mut inn = Envelope::new("s".into());
        out.wrap(json!(1));
        assert!(inn.open(out.wrap(json!(2))).is_err());
        let mut other = Envelope::new("t".into());
        assert!(
            Envelope::new("s".into())
                .open(other.wrap(json!(1)))
                .is_err()
        );
    }
    #[tokio::test]
    async fn frames_cap() {
        let (mut a, mut b) = tokio::io::duplex(1 << 16);
        write(&mut a, b"{}", FRAME_MAX).await.unwrap();
        assert_eq!(read(&mut b, FRAME_MAX).await.unwrap().unwrap(), b"{}");
        assert!(write(&mut a, &[0; 11], 10).await.is_err());
        a.write_all(&(2_000_000u32).to_le_bytes()).await.unwrap();
        assert!(read(&mut b, FRAME_MAX).await.is_err());
        drop(a);
    }
}
