import { useCallback, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { type MovableAgent, MoveAgentDialog } from "./move-agent-dialog.tsx";

/** A button that opens the Move agent dialog. */
export function MoveAgentButton({
  agent,
  label = "Move agent",
  size = "default",
}: {
  agent: MovableAgent;
  label?: string;
  size?: "default" | "xs";
}) {
  const [moving, setMoving] = useState(false);
  const openMove = useCallback(() => setMoving(true), []);
  const closeMove = useCallback(() => setMoving(false), []);
  return (
    <>
      <Button onClick={openMove} size={size} type="button" variant="outline">
        {label}
      </Button>
      {moving ? <MoveAgentDialog header={agent} onClose={closeMove} /> : null}
    </>
  );
}
