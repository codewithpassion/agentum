// The Browser Run conversation Durable Object, named by
// `browserRunObjectName` (`workspace:agent:conversation:browser_run`). It owns
// one conversation's Browser Run browser (docs/v4/browser-control.md, "Browser
// Run driver"). BC.5 gives it the engine, the CDP socket, checkpoints and the
// alarm. Until then it only keeps the legacy tools' session ID, which lived in
// the dropped `browser_sessions` table.
import { DurableObject } from "cloudflare:workers";

const LEGACY_SESSION_KEY = "legacy-session";

interface LegacySession {
  sessionId: string;
  updatedAt: string;
}

export class BrowserRunConversation extends DurableObject<Env> {
  async legacySession(): Promise<LegacySession | null> {
    return (
      (await this.ctx.storage.get<LegacySession>(LEGACY_SESSION_KEY)) ?? null
    );
  }

  async setLegacySession(value: LegacySession): Promise<void> {
    await this.ctx.storage.put(LEGACY_SESSION_KEY, value);
  }
}
