//! Pairing codes, per-profile keys and the one-time challenge.
use crate::instance::{atomic_write, private_dir};
use hmac::{Hmac, Mac};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_MS: i64 = 5 * 60 * 1000;

pub fn same_uid(peer: u32, me: u32) -> bool {
    peer == me
}
pub fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}
pub fn random_hex() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}
fn hmac(key: &[u8], nonce: &str, profile: &str) -> Hmac<Sha256> {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC takes any key length");
    m.update(format!("agentum-shared-tab/v1|{nonce}|{profile}").as_bytes());
    m
}
#[cfg(test)]
pub fn mac(key: &[u8], nonce: &str, profile: &str) -> String {
    hex::encode(hmac(key, nonce, profile).finalize().into_bytes())
}
fn verify(key: &[u8], nonce: &str, profile: &str, mac: &Value) -> bool {
    mac.as_str()
        .filter(|m| is_hex(m, 64))
        .and_then(|m| hex::decode(m).ok())
        .is_some_and(|m| hmac(key, nonce, profile).verify_slice(&m).is_ok())
}
fn digest(code: &str) -> String {
    hex::encode(Sha256::digest(code.trim().to_ascii_uppercase()))
}
#[derive(Serialize, Deserialize)]
struct Pending {
    hash: String,
    expires_ms: i64,
    failures: u32,
}
/// Keys and the pending code live in `<state>/browser/.shared`, a name no profile id can take.
pub struct Store {
    dir: PathBuf,
}
impl Store {
    pub fn new(root: &std::path::Path) -> Self {
        Self {
            dir: root.join(".shared"),
        }
    }
    fn code_file(&self) -> PathBuf {
        self.dir.join("pairing-code")
    }
    pub fn issue(&self, now_ms: i64) -> crate::Result<String> {
        private_dir(&self.dir)?;
        let mut rng = rand::rng();
        let code: String = (0..6)
            .map(|_| ALPHABET[rng.random_range(0..ALPHABET.len())] as char)
            .collect();
        let pending = Pending {
            hash: digest(&code),
            expires_ms: now_ms + CODE_MS,
            failures: 0,
        };
        atomic_write(
            &self.code_file(),
            &serde_json::to_vec(&pending).unwrap_or_default(),
        )?;
        Ok(code)
    }
    /// The code works once. Five wrong tries or the expiry also use it up.
    pub fn redeem(&self, code: &str, now_ms: i64) -> bool {
        let file = self.code_file();
        let Some(mut pending) = fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Pending>(&b).ok())
        else {
            return false;
        };
        if pending.expires_ms <= now_ms {
            let _ = fs::remove_file(&file);
            return false;
        }
        if digest(code) == pending.hash {
            let _ = fs::remove_file(&file);
            return true;
        }
        pending.failures += 1;
        if pending.failures >= 5
            || atomic_write(&file, &serde_json::to_vec(&pending).unwrap_or_default()).is_err()
        {
            let _ = fs::remove_file(&file);
        }
        false
    }
    pub fn key(&self, profile: &str) -> Option<Vec<u8>> {
        if !is_hex(profile, 32) {
            return None;
        }
        let text = fs::read_to_string(self.dir.join("keys").join(profile)).ok()?;
        hex::decode(text.trim()).ok().filter(|k| k.len() == 32)
    }
    fn save_key(&self, profile: &str, key: &[u8]) -> crate::Result<()> {
        let dir = self.dir.join("keys");
        private_dir(&dir)?;
        atomic_write(&dir.join(profile), hex::encode(key).as_bytes())
    }
}
/// One connection's handshake. The nonce is taken by the first answer, right or wrong.
pub struct Handshake {
    pub profile: String,
    nonce: Option<String>,
    key: Option<Vec<u8>>,
}
impl Handshake {
    pub fn hello(msg: &Value, store: &Store) -> Result<(Self, Value), &'static str> {
        let profile = msg["profile"].as_str().filter(|p| is_hex(p, 32));
        let (true, Some(profile)) = (msg["type"] == "hello" && msg["version"] == 1, profile) else {
            return Err("version");
        };
        let key = store.key(profile);
        let nonce = random_hex();
        let challenge = json!({"type":"challenge","nonce":nonce,"paired":key.is_some()});
        Ok((
            Self {
                profile: profile.into(),
                nonce: Some(nonce),
                key,
            },
            challenge,
        ))
    }
    pub fn answer(&mut self, msg: &Value, store: &Store, now_ms: i64) -> Result<(), &'static str> {
        let nonce = self.nonce.take().ok_or("auth")?;
        match msg["type"].as_str() {
            Some("auth") => match &self.key {
                Some(key) if verify(key, &nonce, &self.profile, &msg["mac"]) => Ok(()),
                _ => Err("auth"),
            },
            Some("pair") => {
                let key = msg["key"]
                    .as_str()
                    .filter(|k| is_hex(k, 64))
                    .and_then(|k| hex::decode(k).ok())
                    .ok_or("pair")?;
                if !verify(&key, &nonce, &self.profile, &msg["mac"])
                    || !store.redeem(msg["code"].as_str().unwrap_or_default(), now_ms)
                {
                    return Err("pair");
                }
                store.save_key(&self.profile, &key).map_err(|_| "pair")?;
                self.key = Some(key);
                Ok(())
            }
            _ => Err("auth"),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    pub const PROFILE: &str = "0123456789abcdef0123456789abcdef";
    pub fn pair_msg(challenge: &Value, code: &str, key: &[u8]) -> Value {
        let nonce = challenge["nonce"].as_str().unwrap();
        json!({"type":"pair","code":code,"key":hex::encode(key),"mac":mac(key,nonce,PROFILE)})
    }
    fn hello() -> Value {
        json!({"type":"hello","version":1,"profile":PROFILE})
    }
    #[test]
    fn pairing_codes() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path());
        let code = store.issue(1000).unwrap();
        assert_eq!(code.len(), 6);
        assert!(code.bytes().all(|c| ALPHABET.contains(&c)));
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: PathBuf| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(store.code_file()), 0o600);
        assert_eq!(mode(store.dir.clone()), 0o700);
        assert!(!store.redeem("WRONG1", 1001));
        assert!(store.redeem(&code.to_lowercase(), 1002));
        assert!(!store.redeem(&code, 1003), "single use");
        let code = store.issue(1000).unwrap();
        assert!(!store.redeem(&code, 1000 + CODE_MS), "expired");
        let code = store.issue(1000).unwrap();
        for _ in 0..5 {
            assert!(!store.redeem("XXXXXX", 1001));
        }
        assert!(!store.redeem(&code, 1002), "used up by five failures");
    }
    #[test]
    fn handshake_pair_auth_and_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path());
        let key = [7u8; 32];
        let (mut h, challenge) = Handshake::hello(&hello(), &store).unwrap();
        assert_eq!(challenge["paired"], false);
        let code = store.issue(0).unwrap();
        assert_eq!(
            h.answer(&pair_msg(&challenge, "AAAAAA", &key), &store, 1),
            Err("pair")
        );
        let (mut h, challenge) = Handshake::hello(&hello(), &store).unwrap();
        h.answer(&pair_msg(&challenge, &code, &key), &store, 1)
            .unwrap();
        assert_eq!(store.key(PROFILE).unwrap(), key);
        // Paired: auth with the right key, refused with a wrong one.
        let (mut h, challenge) = Handshake::hello(&hello(), &store).unwrap();
        assert_eq!(challenge["paired"], true);
        let nonce = challenge["nonce"].as_str().unwrap();
        let auth = json!({"type":"auth","mac":mac(&key,nonce,PROFILE)});
        h.answer(&auth, &store, 1).unwrap();
        // The nonce is spent: the same auth again is refused.
        assert_eq!(h.answer(&auth, &store, 1), Err("auth"));
        let (mut h, challenge) = Handshake::hello(&hello(), &store).unwrap();
        let nonce = challenge["nonce"].as_str().unwrap();
        let wrong = json!({"type":"auth","mac":mac(&[8u8;32],nonce,PROFILE)});
        assert_eq!(h.answer(&wrong, &store, 1), Err("auth"));
        // An old nonce's mac does not fit a new challenge.
        let (mut h, _) = Handshake::hello(&hello(), &store).unwrap();
        assert_eq!(h.answer(&auth, &store, 1), Err("auth"));
        assert!(
            Handshake::hello(
                &json!({"type":"hello","version":2,"profile":PROFILE}),
                &store
            )
            .is_err()
        );
        assert!(
            Handshake::hello(
                &json!({"type":"hello","version":1,"profile":"../x"}),
                &store
            )
            .is_err()
        );
    }
    #[test]
    fn mac_matches_the_extension_vector() {
        let key: Vec<u8> = (0..32).collect();
        assert_eq!(
            mac(&key, &"f".repeat(64), PROFILE),
            "3f4721052abe750c61e6754f6f6535e52cfea9fbab9573df8992aeb3938f7400"
        );
    }
    #[test]
    fn uid_check() {
        assert!(same_uid(1000, 1000));
        assert!(!same_uid(0, 1000));
        assert!(!same_uid(1001, 1000));
    }
}
