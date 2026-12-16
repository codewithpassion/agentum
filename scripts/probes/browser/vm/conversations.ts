// biome-ignore-all lint/suspicious/noMisplacedAssertion: standalone Node probe in the VM image
// docker run --rm --security-opt seccomp=unconfined -i bc6 node --input-type=module < scripts/probes/browser/vm/conversations.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { text } from "node:stream/consumers";

async function send(input) {
  const child = spawn(process.execPath, ["/opt/agentum-browser/helper.js"]);
  child.stdin.end(JSON.stringify(input));
  const output = await text(child.stdout);
  assert.ok(output, "helper did not reply");
  return JSON.parse(output);
}
async function rpc(input) {
  let { data, next } = await send(input);
  while (next) {
    // biome-ignore lint/performance/noAwaitInLoops: chunk handle comes from the previous response
    const reply = await send({ id: next, op: "chunk" });
    data += reply.data;
    ({ next } = reply);
  }
  return JSON.parse(data);
}
const origin = "https://fixture.test";
const scopes = ["one", "two"].map((conversationId) => ({
  allowedOrigins: [origin],
  backend: "vm",
  conversationId,
  generation: 1,
  grantEpoch: 0,
  runId: conversationId,
}));
for (const scope of scopes) {
  const value = scope.conversationId;
  const state = {
    cookies: [
      {
        domain: "fixture.test",
        expires: -1,
        httpOnly: true,
        name: "session",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value,
      },
    ],
    currentTab: 0,
    format: 1,
    origins: [
      {
        localStorage: [{ name: "large", value: value.repeat(100_000) }],
        origin,
      },
    ],
    tabs: [{ url: "about:blank" }],
    trimmed: 0,
    visitedOrigins: [origin],
  };
  // biome-ignore lint/performance/noAwaitInLoops: match the VM's serialized opens
  const result = await rpc({ op: "open", origins: [origin], scope, state });
  assert.deepEqual(result.opened, { resumed: false });
}
await Promise.all(
  scopes.map(async (scope) => {
    const command = {
      deadlineMs: Date.now() + 10_000,
      input: {},
      operationId: scope.runId,
      scope,
      tool: "browser_tabs",
    };
    const { result } = await rpc({ command, op: "execute", scope });
    assert.equal(result.outcome.tabs.length, 1);
    const { state } = await rpc({ op: "save", scope });
    assert.equal(state.cookies.length, 1);
    assert.equal(state.cookies[0].value, scope.conversationId);
    assert.equal(
      state.origins[0].localStorage[0].value ===
        scope.conversationId.repeat(100_000),
      true
    );
  })
);
await rpc({ op: "end", scope: scopes[0] });
assert.equal(
  (await rpc({ op: "open", scope: scopes[1] })).opened.resumed,
  true
);
await rpc({ op: "sleep" });
assert.equal(existsSync("/workspace/browser"), false);
console.log("Isolated conversations, chunked saved state and sleep passed");
