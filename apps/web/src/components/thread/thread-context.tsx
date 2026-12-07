import { createContext, useContext } from "react";
import type {
  AnswerPayload,
  RequestView,
} from "#/components/requests/request-card-logic.ts";
import type { FileInfo } from "#/integrations/trpc/types.ts";

/** What the thread's containers read from the task page: the data behind the parts that assistant-ui only has ids for. */
export interface ThreadEnv {
  active?: boolean;
  agentName: string;
  answer: (view: RequestView, payload: AnswerPayload) => Promise<void>;
  canTake?: boolean;
  /** The latest user message, the only one that can be edited. Null when there is none or the thread is read only. */
  editableId: string | null;
  /** Ids of user messages that were edited and resent. */
  edited: ReadonlySet<string>;
  editedRuns?: ReadonlySet<string>;
  failure?: { messageId: string; error: string };
  files: ReadonlyMap<string, FileInfo>;
  filesLine?: {
    messageId: string;
    text: string;
    onOpen: () => void;
    onConflicts?: () => void;
  };
  inControl?: boolean;
  memberLabels?: ReadonlyMap<string, string>;
  /** Notes that the agent moved to another runtime, shown above the message after the move, by message id. */
  movedNotes?: ReadonlyMap<string, readonly string[]>;
  /** Null until mounted, so the server and browser markup match. */
  nowMs: number | null;
  onComputer?: () => void;
  outsideLabels?: ReadonlyMap<string, string>;
  /** Set when the thread can save notes to the agent's memory. */
  remember?: { agentId: string; sessionId: string };
  /** Removes a waiting message: cancels its run before it starts. */
  removeWaiting?: (runId: string) => void;
  requests: ReadonlyMap<string, RequestView>;
  requestTimes?: ReadonlyMap<string, string>;
  runMarkers?: ReadonlyMap<string, { runId: string; label: string }>;
  viewedMessageIds?: ReadonlySet<string>;
  /** Messages sent while a task works that wait for their turn, by message id, with the run that will carry each. */
  waiting?: ReadonlyMap<string, string>;
}

const ThreadEnvContext = createContext<ThreadEnv | null>(null);

export const ThreadEnvProvider = ThreadEnvContext.Provider;

export const useThreadEnv = (): ThreadEnv => {
  const env = useContext(ThreadEnvContext);
  if (env === null) {
    throw new Error("useThreadEnv needs a ThreadEnvProvider above it.");
  }
  return env;
};
