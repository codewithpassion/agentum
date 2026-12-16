import { useRouter } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { Switch } from "#/components/ui/switch.tsx";
import { getTrpc } from "#/integrations/trpc/client";
import type { AgentRecord } from "#/integrations/trpc/types";
import { errorMessage } from "#/lib/error-message";
import { BrowserLocationPicker } from "./browser-location-picker.tsx";
import { browserOn } from "./profile-logic.ts";

/** The on/off switch for the built-in browser and where it runs, shown on the Tools row. Only the owner or an org admin changes them. */
export function BrowserSwitch({
  agent,
  canManage,
  onChanged,
}: {
  agent: AgentRecord;
  canManage: boolean;
  onChanged?: () => void;
}) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const on = browserOn(agent.runtimeConfig);

  const change = useCallback(
    async (checked: boolean) => {
      setSaving(true);
      setError(undefined);
      try {
        await getTrpc().agents.browserSettings.update.mutate({
          agentId: agent.id,
          enabled: checked,
        });
        await router.invalidate();
        onChanged?.();
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setSaving(false);
      }
    },
    [agent.id, onChanged, router]
  );

  return (
    <div className="flex flex-col gap-1">
      <Switch
        aria-label="Browser"
        checked={on}
        disabled={saving || !canManage}
        onCheckedChange={change}
        size="sm"
      />
      {error === undefined ? null : (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      )}
      {on ? (
        <BrowserLocationPicker
          agent={agent}
          canManage={canManage}
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}
