// Browser control (docs/v4/browser-control.md): a conversation's saved browser
// state, its encrypted versions, the intents the gate mints and the captures
// screenshots and GIFs leave. In its own module because a foreign key to
// `sessions` from `agents.ts` would be a circular import.
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { createdAt, id, workspaceId } from "../columns.ts";
import {
  BROWSER_BACKENDS,
  BROWSER_CAPTURE_KINDS,
  BROWSER_INTENT_KINDS,
  BROWSER_INTENT_STATUSES,
  BROWSER_LOCATIONS,
  BROWSER_MODES,
  BROWSER_STATE_VERSION_STATUSES,
} from "../shared.ts";
import { agents } from "./agents.ts";
import { machines } from "./machines.ts";
import { runRequests } from "./requests.ts";
import { runs } from "./runs.ts";
import { sessions } from "./sessions.ts";
import { workspaces } from "./workspaces.ts";

/**
 * One conversation's browser on one backend ("Saved browser state"). No URL,
 * title or origin is stored in the clear: visited origins live in
 * `origins_enc` (encrypted with `encryptSecret`) and inside each blob.
 */
export const browserStates = sqliteTable(
  "browser_states",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    backend: text("backend", { enum: BROWSER_BACKENDS }).notNull(),
    // The run whose claim holds the live browser now, or null between runs.
    claimRunId: text("claim_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    // Committed version numbers in `browser_state_versions`. Reads try current, then previous.
    currentVersion: integer("current_version"),
    // Set when a save failed; cleared by the next success. Capabilities report degraded durability meanwhile.
    durabilityDegradedAt: text("durability_degraded_at"),
    // ISO. The last browser call plus 24 hours. Every read refuses a row past it.
    expiresAt: text("expires_at").notNull(),
    // Bumped by Forget, a takeover hand back and a lost controller, so a late save cannot promote and stale writers are fenced.
    generation: integer("generation").notNull().default(0),
    // Shared tab: the epoch of the live grant, 0 for none. Revoked at run end.
    grantEpoch: integer("grant_epoch").notNull().default(0),
    // Shared tab: Clerk user id of the member who granted the tab. Requests touching it go only to them.
    grantedByUserId: text("granted_by_user_id"),
    id: id(),
    lastCallAt: text("last_call_at").notNull(),
    lastCheckpointAt: text("last_checkpoint_at"),
    // Pinned on the conversation's first browser call; a change ends the browser.
    location: text("location", { enum: BROWSER_LOCATIONS }).notNull(),
    // Clerk user id whose login the state carries: last takeover claimant, fill_secret approver, or the run's onBehalfOfUserId. May be null.
    loginUserId: text("login_user_id"),
    // Machine private mode and shared tab: the machine the browser runs on.
    machineId: text("machine_id").references(() => machines.id),
    mode: text("mode", { enum: BROWSER_MODES }).notNull(),
    // Encrypted JSON array of visited origins, bounded; drives export, restore and the new-destination rule.
    originsEnc: text("origins_enc"),
    // Fingerprint of the key that wrapped `origins_enc`, so rotation knows to rewrap it.
    originsKeyFingerprint: text("origins_key_fingerprint"),
    previousVersion: integer("previous_version"),
    // Machine private mode: the opaque profile ID the server minted, replaced when the browser ends.
    profileId: text("profile_id"),
    // Bumped when a run that used the browser ends, so refs, cursors and dialog IDs never cross a run boundary.
    runFence: integer("run_fence").notNull().default(0),
    // How many origins, records or keys the last save left out (a count, never names).
    trimmed: integer("trimmed").notNull().default(0),
    updatedAt: text("updated_at").notNull(),
    workspaceId: workspaceId().references(() => workspaces.id),
  },
  (t) => [
    uniqueIndex("browser_states_key_unique").on(
      t.workspaceId,
      t.agentId,
      t.conversationId,
      t.backend
    ),
    index("browser_states_expires_idx").on(t.expiresAt),
    index("browser_states_claim_idx")
      .on(t.claimRunId)
      .where(sql`${t.claimRunId} is not null`),
    index("browser_states_machine_idx")
      .on(t.machineId)
      .where(sql`${t.machineId} is not null`),
  ]
);

/**
 * One saved blob of a state ("Versions"). Only `wrapped_key`,
 * `key_fingerprint` and `status` change after insert: the key on rewrap, the
 * status on promotion or revocation. Pending and revoked versions are never read.
 */
export const browserStateVersions = sqliteTable(
  "browser_state_versions",
  {
    byteSize: integer("byte_size").notNull(),
    createdAt: createdAt(),
    generation: integer("generation").notNull(),
    keyFingerprint: text("key_fingerprint").notNull(),
    // `browser-states/<workspace>/<state>/<version>` in the BROWSER_STATE bucket.
    r2Key: text("r2_key").notNull(),
    sha256: text("sha256").notNull(),
    stateId: text("state_id")
      .notNull()
      .references(() => browserStates.id, { onDelete: "cascade" }),
    status: text("status", { enum: BROWSER_STATE_VERSION_STATUSES }).notNull(),
    version: integer("version").notNull(),
    workspaceId: workspaceId().references(() => workspaces.id),
    // The data key, wrapped with `encryptSecret` under field `data_key:<version>`.
    wrappedKey: text("wrapped_key").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.stateId, t.version] }),
    index("browser_state_versions_status_idx").on(t.status, t.createdAt),
  ]
);

/**
 * What the gate allowed for a call that needed a person or an input rule
 * ("Approvals and requests" rule 4). The browser service finds it by run,
 * tool and input digest and consumes it once at dispatch. A late-discovery
 * approval is bound to run and origin only (`kind` late_origin, digest of the
 * origin).
 */
export const browserIntents = sqliteTable(
  "browser_intents",
  {
    consumedAt: text("consumed_at"),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    // The resolved tab and document the gate pinned, or null when the call names none.
    documentId: text("document_id"),
    // Encrypted JSON of the effect, for example "navigate to origin X". Never in the clear.
    effectEnc: text("effect_enc"),
    expiresAt: text("expires_at").notNull(),
    id: id(),
    // Hex SHA-256 over the canonical full input (or the origin, for late_origin).
    inputDigest: text("input_digest").notNull(),
    kind: text("kind", { enum: BROWSER_INTENT_KINDS }).notNull(),
    // The request a person answered, when one was needed.
    requestId: text("request_id").references(() => runRequests.id, {
      onDelete: "set null",
    }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    status: text("status", { enum: BROWSER_INTENT_STATUSES })
      .notNull()
      .default("live"),
    tabId: text("tab_id"),
    toolKey: text("tool_key").notNull(),
    workspaceId: workspaceId().references(() => workspaces.id),
  },
  (t) => [
    index("browser_intents_lookup_idx").on(
      t.runId,
      t.toolKey,
      t.inputDigest,
      t.status
    ),
    index("browser_intents_expires_idx").on(t.expiresAt),
  ]
);

/**
 * A screenshot or GIF in the BROWSER_STATE bucket under `captures/`, served
 * to members who can read the conversation until `expires_at` ("Captures").
 * Keep copies it into the library as a normal file; the row still expires.
 */
export const browserCaptures = sqliteTable(
  "browser_captures",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    byteSize: integer("byte_size").notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    expiresAt: text("expires_at").notNull(),
    id: id(),
    kind: text("kind", { enum: BROWSER_CAPTURE_KINDS }).notNull(),
    // `captures/<workspace>/<capture id>` in the BROWSER_STATE bucket.
    r2Key: text("r2_key").notNull(),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    sha256: text("sha256").notNull(),
    workspaceId: workspaceId().references(() => workspaces.id),
  },
  (t) => [
    index("browser_captures_conversation_idx").on(
      t.workspaceId,
      t.conversationId
    ),
    index("browser_captures_expires_idx").on(t.expiresAt),
  ]
);
