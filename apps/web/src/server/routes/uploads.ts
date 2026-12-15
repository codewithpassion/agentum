// `PUT /api/uploads/<token>`: the body is a file staged for a later tool call
// (`request_upload`, then `import_skill` with the upload id). The token in the
// path is the only credential, and it allows nothing but storing these bytes;
// the tool call that uses them runs on the caller's own MCP credential. POST
// is accepted too, for clients that cannot send PUT. Mount with
// `runtimeRoutes.route("/api/uploads", uploadRoutes())`.

import { readCappedBody } from "@repo/app-gateway/body";
import { isServiceError } from "@repo/services/errors";
import { UPLOAD_MAX_BYTES } from "@repo/services/uploads";
import type { Context } from "hono";
import { type AppEnv, bearerGroup } from "./groups.ts";

const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const TOO_LARGE = 413;
const UNAVAILABLE = 503;

const stage = async (c: Context<AppEnv>): Promise<Response> => {
  const { uploads } = c.get("composed").services;
  if (!uploads) {
    return c.json({ error: "Uploads are not set up here." }, UNAVAILABLE);
  }
  const read = await readCappedBody(c.req.raw, UPLOAD_MAX_BYTES);
  if (!read.ok) {
    return c.json({ error: read.error }, read.status);
  }
  if (read.bytes.byteLength === 0) {
    return c.json(
      { error: "The body is empty. Send the file's bytes as the body." },
      BAD_REQUEST
    );
  }
  try {
    const stored = await uploads.store(c.req.param("token") ?? "", read.bytes);
    if (!stored) {
      return c.json(
        { error: "The upload URL is not valid or has expired." },
        UNAUTHORIZED
      );
    }
    return c.json({ bytes: read.bytes.byteLength, uploadId: stored.uploadId });
  } catch (error) {
    if (isServiceError(error)) {
      return c.json({ error: error.message }, TOO_LARGE);
    }
    throw error;
  }
};

export const uploadRoutes = () => {
  const routes = bearerGroup();
  routes.put("/:token", stage);
  routes.post("/:token", stage);
  return routes;
};
