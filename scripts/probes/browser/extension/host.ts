// The B1 probe's native messaging host, built with `bun build --compile`.
// It logs every start, so extension.ts can tell whether Chrome ever launched
// a host whose manifest does not list the extension. It answers:
//   echo  -> the length it received
//   big   -> a payload of the requested size (to test Chrome's 1 MiB cap)
//   done  -> writes the extension's results to result.json
// Framing is Chrome's: a 4-byte native-endian length, then UTF-8 JSON.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const folder = process.env.PROBE_EXTENSION_DIR ?? "/tmp";
appendFileSync(
  join(folder, "spawns.log"),
  `${JSON.stringify({ argv: process.argv.slice(1), exec: process.execPath })}\n`
);

function send(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

function handle(message: {
  results?: unknown;
  size?: number;
  payload?: string;
  type: string;
}): void {
  if (message.type === "echo") {
    send({ length: message.payload?.length ?? 0, type: "echo" });
  } else if (message.type === "big") {
    send({ payload: "b".repeat(message.size ?? 0), type: "big" });
  } else if (message.type === "done") {
    writeFileSync(
      join(folder, "result.json"),
      `${JSON.stringify(message.results, null, 2)}\n`
    );
    send({ type: "ack" });
  }
}

let buffered = Buffer.alloc(0);
for await (const chunk of process.stdin) {
  buffered = Buffer.concat([buffered, chunk as Buffer]);
  while (buffered.length >= 4) {
    const length = buffered.readUInt32LE(0);
    if (buffered.length < 4 + length) {
      break;
    }
    const body = buffered.subarray(4, 4 + length).toString("utf8");
    buffered = buffered.subarray(4 + length);
    handle(JSON.parse(body));
  }
}
