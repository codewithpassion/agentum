import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpPorts, UploadSlot } from "../ports";
import { registerTools } from "../register";
import { agentumTools } from "../server";
import { connectClient, textOf } from "../testing";
import { uploadTools } from "./uploads";

const SLOT: UploadSlot = {
  expiresAt: "2026-12-16T10:15:00.000Z",
  maxBytes: 33_554_432,
  uploadId: "0b6c6a43-6d5e-4bd2-9c39-25b0f1ad4c11",
  url: "https://agentum.example/api/uploads/ag_upl_abc.def",
};

test("request_upload returns the slot and a ready curl line", async () => {
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(
    server,
    uploadTools(() => Promise.resolve(SLOT))
  );
  const { client, close } = await connectClient(server);
  const result = await client.callTool({
    arguments: {},
    name: "request_upload",
  });
  await close();
  expect(result.structuredContent).toEqual({ upload: SLOT });
  const text = textOf(result);
  expect(text).toContain(
    `curl -X PUT --data-binary @<path-to-file> "${SLOT.url}"`
  );
  expect(text).toContain("curl.exe");
  expect(text).toContain(
    `uploadId "${SLOT.uploadId}" to artifact_create, artifact_update, library_write or import_skill`
  );
});

test("request_upload is offered only with its port and never to a read-only caller", () => {
  const names = (ports: Partial<McpPorts>, readOnly: boolean) =>
    agentumTools(ports as McpPorts, { readOnly }).map((tool) => tool.name);
  const withPort = { requestUpload: () => Promise.resolve(SLOT) };
  expect(names(withPort, false)).toContain("request_upload");
  expect(names(withPort, true)).not.toContain("request_upload");
  expect(names({}, false)).not.toContain("request_upload");
});
