import { useCallback, useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "#/components/ui/alert-dialog";
import { Button } from "#/components/ui/button";
import { useViewer } from "#/hooks/use-viewer.ts";
import { getTrpc } from "#/integrations/trpc/client";
import { errorMessage } from "#/lib/error-message";
import { type BrowserLineStatus, browserLine } from "./browser-line-logic.ts";

/**
 * The conversation's browser in one line, with "Forget browser", which ends
 * the browser and deletes its saved state after the person confirms. Shows
 * nothing while the conversation has no browser. `refreshKey` reloads the
 * line, such as when a run ends.
 */
export function BrowserLine({
  conversationId,
  refreshKey,
}: {
  conversationId: string;
  refreshKey?: string;
}) {
  const viewer = useViewer();
  const [status, setStatus] = useState<BrowserLineStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey only triggers a reload
  useEffect(() => {
    let live = true;
    getTrpc()
      .browser.status.query({ conversationId })
      .then((next) => {
        if (live) {
          setStatus(next);
        }
      })
      .catch(() => {
        // The line is a hint; a failed read shows nothing.
      });
    return () => {
      live = false;
    };
  }, [conversationId, refreshKey]);

  const forget = useCallback(async () => {
    setPending(true);
    setError(null);
    try {
      await getTrpc().browser.forget.mutate({ conversationId });
      setStatus(null);
      setConfirming(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(false);
    }
  }, [conversationId]);

  const confirm = useCallback(() => setConfirming(true), []);

  if (status === null) {
    return null;
  }
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
      <span data-testid="browser-line">{browserLine(status, viewer)}</span>
      <Button
        className="h-auto px-1 py-0 text-xs"
        onClick={confirm}
        size="sm"
        type="button"
        variant="link"
      >
        Forget browser
      </Button>
      {confirming ? (
        <AlertDialog onOpenChange={setConfirming} open>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Forget this browser?</AlertDialogTitle>
              <AlertDialogDescription>
                This closes the conversation's browser and deletes its saved
                logins and tabs. The next browser call starts signed out. It
                cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {error === null ? null : (
              <p className="text-destructive text-sm" role="alert">
                {error}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
              <Button disabled={pending} onClick={forget} variant="destructive">
                Forget browser
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}
