import { cookieGroup } from "./groups.ts";
import { type SessionDeps, serviceRefusal, sessionUser } from "./respond.ts";

export const captureRoutes = (deps: SessionDeps) => {
  const routes = cookieGroup();
  routes.get("/:id", async (c) => {
    const principal = await sessionUser(c, deps);
    if (!principal) {
      return c.json({ error: "Sign in required." }, 401);
    }
    try {
      const { bytes, mimeType } = await c
        .get("composed")
        .services.browserCaptures.read(principal, c.req.param("id"));
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Type": mimeType,
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    } catch (error) {
      return serviceRefusal(c, error);
    }
  });
  routes.post("/:id/keep", async (c) => {
    const principal = await sessionUser(c, deps);
    if (!principal) {
      return c.json({ error: "Sign in required." }, 401);
    }
    try {
      return c.json(
        await c
          .get("composed")
          .services.browserCaptures.keep(principal, c.req.param("id"))
      );
    } catch (error) {
      return serviceRefusal(c, error);
    }
  });
  return routes;
};
