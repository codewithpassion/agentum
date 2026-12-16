import type { BrowserLocation, BrowserMode } from "@repo/protocol/browser";
import { useRouter } from "@tanstack/react-router";
import { useCallback, useId, useState } from "react";
import { Label } from "#/components/ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "#/components/ui/select.tsx";
import { getTrpc } from "#/integrations/trpc/client";
import type { AgentRecord } from "#/integrations/trpc/types";
import { errorMessage } from "#/lib/error-message";
import {
  BROWSER_LOCATION_LABELS,
  BROWSER_MODE_LABELS,
  browserLocationChoices,
  browserPlacementOf,
  locationPatch,
} from "./browser-settings-logic.ts";

/** Where the agent's browser runs, and on the computer whether it gets its own browser or a shared tab. */
export function BrowserLocationPicker({
  agent,
  canManage,
  onChanged,
}: {
  agent: AgentRecord;
  canManage: boolean;
  onChanged?: () => void;
}) {
  const router = useRouter();
  const locationId = useId();
  const modeId = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const { location, mode } = browserPlacementOf(agent.runtimeConfig);
  const choices = browserLocationChoices(agent);

  const save = useCallback(
    async (patch: { location?: BrowserLocation; mode?: BrowserMode }) => {
      setSaving(true);
      setError(undefined);
      try {
        await getTrpc().agents.browserSettings.update.mutate({
          agentId: agent.id,
          ...patch,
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
  const changeLocation = useCallback(
    (value: BrowserLocation) => save(locationPatch(value, mode)),
    [mode, save]
  );
  const changeMode = useCallback(
    (value: BrowserMode) => save({ mode: value }),
    [save]
  );

  if (choices.length === 1 && mode === "private") {
    return null;
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="grid gap-1">
          <Label htmlFor={locationId}>Browser runs on</Label>
          <Select
            disabled={saving || !canManage}
            onValueChange={changeLocation}
            value={location}
          >
            <SelectTrigger id={locationId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((choice) => (
                <SelectItem key={choice} value={choice}>
                  {BROWSER_LOCATION_LABELS[choice]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {location === "machine" ? (
          <div className="grid gap-1">
            <Label htmlFor={modeId}>Uses</Label>
            <Select
              disabled={saving || !canManage}
              onValueChange={changeMode}
              value={mode}
            >
              <SelectTrigger id={modeId}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(["private", "shared_tab"] as const).map((choice) => (
                  <SelectItem key={choice} value={choice}>
                    {BROWSER_MODE_LABELS[choice]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>
      {error === undefined ? null : (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
