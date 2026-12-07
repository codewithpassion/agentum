import { useAuiState } from "@assistant-ui/react";
import type { ReactNode } from "react";
import { useThreadEnv } from "./thread-context.tsx";

const RULE =
  "flex items-center gap-2 text-muted-foreground text-xs before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border";

/** A note across the thread that its agent moved to another runtime. */
export function MovedNote({ text }: { text: string }) {
  return (
    <p className={`${RULE} text-center`} data-testid="thread-moved-note">
      <span className="max-w-prose">{text}</span>
    </p>
  );
}

/** Each run starts at its first message; the viewed older run has a cyan rule. A move note goes above the message after it. */
export function RunMarker({ children }: { children: ReactNode }) {
  const id = useAuiState((state) => state.message.id);
  const { movedNotes, runMarkers, viewedMessageIds } = useThreadEnv();
  const marker = runMarkers?.get(id);
  const notes = movedNotes?.get(id) ?? [];
  return (
    <div
      className={
        viewedMessageIds?.has(id) ? "border-info border-l-2 pl-3" : undefined
      }
    >
      {notes.map((text) => (
        <div className="mb-4" key={text}>
          <MovedNote text={text} />
        </div>
      ))}
      {marker === undefined ? null : (
        <div className={`mb-4 ${RULE}`} id={`thread-run-${marker.runId}`}>
          {marker.label}
        </div>
      )}
      {children}
    </div>
  );
}
