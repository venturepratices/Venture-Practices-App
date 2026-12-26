"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

type Discovery = {
  saved: boolean;
  preview: { pipeline: string; ghlPipeline: string; stages: { name: string; matched: boolean }[] }[];
  unmatchedPipelines: string[];
  unmatchedStages: string[];
};

type ContactSummary = {
  scanned: number;
  /** The last person looked at: the next call goes on from there. */
  lastId: string | null;
  matched: number;
  no_match: number;
  already_linked: number;
  error: number;
  remaining: number;
};

const CARD = "rounded-[12px] border bg-card p-4 shadow-sm";

type PostResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function post<T>(url: string, body?: unknown): Promise<PostResult<T>> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) return { ok: false, error: data.error ?? "Something went wrong." };
    return { ok: true, data };
  } catch {
    return { ok: false, error: "Could not reach the server." };
  }
}

export function SyncHealthControls({ paused, failed }: { paused: boolean; failed: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<Discovery | null>(null);
  const [contacts, setContacts] = useState<ContactSummary | null>(null);

  async function run<T>(name: string, url: string, body: unknown, onDone: (data: T) => void) {
    setBusy(name);
    const result = await post<T>(url, body);
    setBusy(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onDone(result.data);
    router.refresh();
  }

  /** Goes through everyone still unlinked, one batch per call, adding up the counts as they come in. */
  async function backfillContacts() {
    setBusy("contacts");
    setContacts(null);
    let total: ContactSummary = { scanned: 0, lastId: null, matched: 0, no_match: 0, already_linked: 0, error: 0, remaining: 0 };
    do {
      const result: PostResult<ContactSummary> = await post<ContactSummary>(
        "/api/sales/admin/ghl-backfill/backfill-contacts",
        total.lastId ? { afterId: total.lastId } : {},
      );
      if (!result.ok) {
        toast.error(result.error);
        break;
      }
      const batch = result.data;
      total = {
        scanned: total.scanned + batch.scanned,
        lastId: batch.lastId,
        matched: total.matched + batch.matched,
        no_match: total.no_match + batch.no_match,
        already_linked: total.already_linked + batch.already_linked,
        error: total.error + batch.error,
        remaining: batch.remaining,
      };
      setContacts(total);
    } while (total.lastId);
    setBusy(null);
    router.refresh();
  }

  const spinner = (name: string) => (busy === name ? <Loader2 className="size-4 animate-spin" /> : null);

  return (
    <div className="space-y-4">
      <div className={CARD}>
        <h2 className="text-sm font-semibold">Controls</h2>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <Button
            variant={paused ? "default" : "outline"}
            disabled={busy !== null}
            onClick={() =>
              run<{ paused: boolean }>("pause", "/api/sales/sync-health/pause", { paused: !paused }, (d) =>
                toast.success(d.paused ? "Sync paused." : "Sync resumed."),
              )
            }
          >
            {spinner("pause")}
            {paused ? "Resume sync" : "Pause sync"}
          </Button>
          <Button
            variant="outline"
            disabled={busy !== null || failed === 0}
            onClick={() =>
              run<{ requeued: number }>("retry", "/api/sales/sync-health/retry-failed", undefined, (d) =>
                toast.success(`${d.requeued} failed ${d.requeued === 1 ? "change" : "changes"} queued again.`),
              )
            }
          >
            {spinner("retry")}
            Retry failed ({failed})
          </Button>
        </div>
      </div>

      <div className={CARD}>
        <h2 className="text-sm font-semibold">Backfill</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          One time, in this order. Each step is safe to run again.
        </p>
        <div className="mt-3 space-y-4">
          <div className="space-y-2">
            <p className="text-sm font-medium">1. Match pipelines and stages</p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                variant="outline"
                disabled={busy !== null}
                onClick={() =>
                  run<Discovery>("discover", "/api/sales/admin/ghl-backfill/discover-config", {}, setDiscovery)
                }
              >
                {spinner("discover")}
                Discover pipelines
              </Button>
              {discovery && !discovery.saved && discovery.preview.length > 0 ? (
                <Button
                  disabled={busy !== null}
                  onClick={() =>
                    run<Discovery>(
                      "save-map",
                      "/api/sales/admin/ghl-backfill/discover-config",
                      { confirm: true },
                      (d) => {
                        setDiscovery(d);
                        toast.success("Mapping saved.");
                      },
                    )
                  }
                >
                  {spinner("save-map")}
                  Save this mapping
                </Button>
              ) : null}
            </div>
            {discovery ? (
              <div className="space-y-2 text-sm">
                {discovery.preview.map((p) => (
                  <p key={p.pipeline}>
                    <span className="font-medium">{p.pipeline}</span> matches {p.ghlPipeline}:{" "}
                    {p.stages.filter((s) => s.matched).length} of {p.stages.length} stages match.
                  </p>
                ))}
                {discovery.unmatchedPipelines.length > 0 ? (
                  <p className="text-destructive">No match in HighLevel: {discovery.unmatchedPipelines.join(", ")}.</p>
                ) : null}
                {discovery.unmatchedStages.length > 0 ? (
                  <p className="text-muted-foreground">Stages with no match: {discovery.unmatchedStages.join("; ")}.</p>
                ) : null}
                {discovery.saved ? <p className="text-muted-foreground">Saved.</p> : null}
              </div>
            ) : null}
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">2. Link people to HighLevel contacts</p>
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() => void backfillContacts()}
            >
              {spinner("contacts")}
              Backfill contact ids
            </Button>
            {contacts ? (
              <p className="text-sm">
                Looked at {contacts.scanned}: {contacts.matched} linked, {contacts.no_match} with no match,{" "}
                {contacts.already_linked} already linked to someone else, {contacts.error} failed.{" "}
                {contacts.remaining} still unlinked.
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">3. Create missing opportunities</p>
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() =>
                run<{ queued: number; alreadyQueued: number }>(
                  "opps",
                  "/api/sales/admin/ghl-backfill/create-missing-opportunities",
                  undefined,
                  (d) => toast.success(`${d.queued} deals queued (${d.alreadyQueued} were already queued).`),
                )
              }
            >
              {spinner("opps")}
              Create missing opportunities
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
