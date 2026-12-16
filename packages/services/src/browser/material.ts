import type { EngineSecret, EngineUpload } from "@repo/browser-engine";
import {
  BROWSER_LIMITS,
  type BrowserToolName,
  browserInputSchemas,
} from "@repo/protocol/browser";
import { sha256Bytes } from "../crypto.ts";
import type { LibraryService } from "../library.ts";
import type { RunRecord } from "../runs/types.ts";
import type { SecretsService } from "../secrets.ts";

export interface BrowserMaterialDeps {
  library?: Pick<LibraryService, "stat" | "versions" | "readVersion">;
  secrets?: Pick<SecretsService, "browserGrantFor">;
}
export class MaterialDenied extends Error {}
const denied = () =>
  new MaterialDenied(
    "The library file is unavailable, changed or unsupported."
  );
const mime = new Map([
  ["pdf", "application/pdf"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["csv", "text/csv"],
  ["json", "application/json"],
]);
function matches(bytes: Uint8Array, type: string) {
  const prefix = new TextDecoder().decode(bytes.subarray(0, 12));
  switch (type) {
    case "application/pdf":
      return prefix.startsWith("%PDF-");
    case "image/png":
      return bytes[0] === 137 && prefix.slice(1, 8) === "PNG\r\n\x1a\n";
    case "image/jpeg":
      return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case "image/gif":
      return prefix.startsWith("GIF89a") || prefix.startsWith("GIF87a");
    case "image/webp":
      return prefix.startsWith("RIFF") && prefix.endsWith("WEBP");
    default: {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (type === "application/json") {
        JSON.parse(text);
      }
      return !bytes.includes(0);
    }
  }
}
interface Material {
  binding: unknown;
  secret?: EngineSecret;
  upload?: EngineUpload;
}
async function file(
  library: BrowserMaterialDeps["library"],
  run: RunRecord,
  raw: unknown,
  read: boolean
): Promise<Material> {
  if (!library) {
    throw denied();
  }
  const input = browserInputSchemas.browser_upload.parse(raw);
  const path = input.path.startsWith("/library/")
    ? input.path.slice(9)
    : input.path;
  const principal = {
    agentId: run.agentId,
    kind: "run",
    runId: run.id,
    workspaceId: run.workspaceId,
  } as const;
  // Both lookups enforce canReadAt as the run, even for a system gate call.
  const entry = await library.stat(principal, path);
  const fileName = entry.path.split("/").at(-1) ?? "";
  const mimeType = mime.get(fileName.split(".").at(-1)?.toLowerCase() ?? "");
  if (
    !mimeType ||
    entry.kind !== "file" ||
    !fileName.includes(".") ||
    entry.size > BROWSER_LIMITS.maxUploadBytes ||
    (input.etag && input.etag !== entry.etag)
  ) {
    throw denied();
  }
  const [version] = await library.versions(principal, entry.path);
  if (
    !version?.blobKey ||
    entry.etag !== version.etag ||
    entry.size !== version.size
  ) {
    throw denied();
  }
  const { sha256 } = version;
  const binding = { input, sha256 };
  if (!read) {
    return { binding };
  }
  const { bytes } = await library.readVersion(principal, version.id);
  if (
    bytes.length !== version.size ||
    (await sha256Bytes(bytes)) !== sha256 ||
    !matches(bytes, mimeType)
  ) {
    throw denied();
  }
  return { binding, upload: { bytes, fileName, mimeType, sha256 } };
}
export async function material(
  deps: BrowserMaterialDeps,
  run: RunRecord,
  tool: BrowserToolName,
  input: unknown,
  read = false
): Promise<Material> {
  if (tool === "browser_upload") {
    return await file(deps.library, run, input, read).catch(() => {
      throw denied();
    });
  }
  if (tool !== "browser_fill_secret") {
    return { binding: input };
  }
  const parsed = browserInputSchemas.browser_fill_secret.safeParse(input);
  const grant = parsed.success
    ? await deps.secrets?.browserGrantFor(
        run.workspaceId,
        run.agentId,
        run.id,
        parsed.data.secret,
        read
      )
    : null;
  if (!grant?.allowedHosts.length || (read && !grant.value)) {
    throw new MaterialDenied(
      "That secret is not granted to this agent for this run, or has no allowed hosts, so it can't be filled in."
    );
  }
  const { revision, value, name, allowedHosts } = grant;
  return {
    binding: { input, revision },
    secret: value ? { allowedHosts, name, value } : undefined,
  };
}
