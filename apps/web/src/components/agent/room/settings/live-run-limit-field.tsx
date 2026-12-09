import { MAX_LIVE_RUN_LIMIT } from "@repo/db/shared";
import { useRouter } from "@tanstack/react-router";
import { type ChangeEvent, useCallback, useState } from "react";
import { Field, FieldDescription, FieldLabel } from "#/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "#/components/ui/native-select";
import { getTrpc } from "#/integrations/trpc/client";
import { errorMessage } from "#/lib/error-message";

const ID = "agent-live-run-limit";
const LIMITS = Array.from({ length: MAX_LIVE_RUN_LIMIT }, (_, at) => at + 1);

/** How many tasks a cloud or machine agent runs at once. Saves on pick and shows the server's refusal under the field. */
export function LiveRunLimitField({
  agentId,
  liveRunLimit,
}: {
  agentId: string;
  liveRunLimit: number;
}) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const change = useCallback(
    async (event: ChangeEvent<HTMLSelectElement>) => {
      setSaving(true);
      setError(undefined);
      try {
        await getTrpc().agents.update.mutate({
          id: agentId,
          patch: { liveRunLimit: Number(event.target.value) },
        });
        await router.invalidate();
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setSaving(false);
      }
    },
    [agentId, router]
  );
  return (
    <Field>
      <FieldLabel htmlFor={ID}>Tasks at once</FieldLabel>
      <NativeSelect
        disabled={saving}
        id={ID}
        onChange={change}
        value={String(liveRunLimit)}
      >
        {LIMITS.map((limit) => (
          <NativeSelectOption key={limit} value={String(limit)}>
            {limit === 1 ? "1, one task at a time" : String(limit)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <FieldDescription>
        How many conversations the agent works on at the same time. Messages in
        one conversation still go one at a time. The weekly limit is checked
        when a task ends, so above 1 the agent can pass its weekly limit by up
        to that many tasks. Tasks of a Linux VM agent share its VM, and a script
        that calls a host with a proxy secret must then send the task's
        X-Agentum-Egress-Token header. A machine agent goes above 1 once its
        machine runs an agentum client that can.
      </FieldDescription>
      {error === undefined ? null : (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      )}
    </Field>
  );
}
