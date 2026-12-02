"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Bot, CircleAlert, DatabaseZap, Flame, FlaskConical, Inbox, Lock, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { toast } from "sonner";

import { saveHotSettingsRequest, saveSettingsRequest } from "@/lib/sales/api-client";
import { assignmentLine } from "@/lib/sales/leads-client";
import { refreshAfterWrite } from "@/lib/sales/panel-url";
import type { HotSettings, HotVisibility, LeadAssignmentView, StageSettings } from "@/lib/sales/settings";
import {
  type AssignmentDraft,
  assignmentError,
  draftFromView,
  pipelineLine,
  SALES_RULES,
  settingsPatch,
} from "@/lib/sales/settings-client";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { LeadAssignmentCard } from "@/components/sales/lead-assignment-card";
import { StageEditorDialog } from "@/components/sales/stage-editor-dialog";

// The Sales settings screen on the client (Mockup v2 `viewSettings`): the
// "Who gets new leads" card with the save bar, the "Rules (always on)" list
// and the "Pipelines and stages" list with Edit stages. Admins only (the page
// gates this with notFound() for non-admins). Cards stack on phones; checkbox
// rows wrap with 40px hit areas; the pipeline row's Edit button drops under
// the name under 640px.

/** The card container (white box with a soft shadow, as other Sales cards). */
const CARD = "rounded-[12px] border bg-card shadow-sm";
const CARD_HEAD =
  "flex items-center gap-2 border-b px-4 py-3 text-[14px] font-semibold text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground";

function CardHeader({ icon: Icon, children }: { icon: LucideIcon; children: React.ReactNode }) {
  return (
    <div className={CARD_HEAD}>
      <Icon aria-hidden="true" />
      <h3 className="m-0 text-[14px] font-semibold">{children}</h3>
    </div>
  );
}

const HOT_DEFAULTS: HotSettings = { hotAutoDropDays: 30, hotVisibility: "only_me", hotMondayDigest: false };

/** The Hot 100 card: auto-drop days, who can see a list, the Monday Slack digest. Saves on its own button. */
function HotSettingsCard({ saved }: { saved: HotSettings }) {
  const router = useRouter();
  const [view, setView] = useState<HotSettings>(saved);
  const [days, setDays] = useState(String(saved.hotAutoDropDays));
  const [visibility, setVisibility] = useState<HotVisibility>(saved.hotVisibility);
  const [digest, setDigest] = useState(saved.hotMondayDigest);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (view !== saved) {
    setView(saved);
    setDays(String(saved.hotAutoDropDays));
    setVisibility(saved.hotVisibility);
    setDigest(saved.hotMondayDigest);
    setError(null);
  }

  const parsedDays = Number(days);
  const daysValid = days.trim() !== "" && Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 365;
  const dirty =
    daysValid && parsedDays !== view.hotAutoDropDays
      ? true
      : visibility !== view.hotVisibility || digest !== view.hotMondayDigest;
  const inlineError = daysValid ? null : "Use a whole number of days from 1 to 365.";

  function onCancel() {
    setDays(String(view.hotAutoDropDays));
    setVisibility(view.hotVisibility);
    setDigest(view.hotMondayDigest);
    setError(null);
  }

  async function onSave() {
    if (!daysValid) return;
    setError(null);
    setSaving(true);
    try {
      const result = await saveHotSettingsRequest({
        ...(parsedDays !== view.hotAutoDropDays ? { hotAutoDropDays: parsedDays } : {}),
        ...(visibility !== view.hotVisibility ? { hotVisibility: visibility } : {}),
        ...(digest !== view.hotMondayDigest ? { hotMondayDigest: digest } : {}),
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(result.data.settings);
      toast.success("Saved.");
      refreshAfterWrite(router);
    } finally {
      setSaving(false);
    }
  }

  const fieldLabel = "text-[13.5px] font-medium text-foreground";
  const help = "m-0 text-[12.5px] text-muted-foreground";
  const choice = "flex min-h-10 items-center gap-2 text-[13.5px]";

  return (
    <section className={CARD}>
      <CardHeader icon={Flame}>Hot 100</CardHeader>
      <div className="flex flex-col gap-4 px-4 py-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="hot-auto-drop-days" className={fieldLabel}>
            Auto-drop after (days)
          </label>
          <input
            id="hot-auto-drop-days"
            type="number"
            inputMode="numeric"
            min={1}
            max={365}
            step={1}
            value={days}
            onChange={(event) => setDays(event.target.value)}
            aria-invalid={!daysValid}
            className="h-9 w-28 rounded-lg border bg-background px-2.5 text-[14px] focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-11"
          />
          <p className={help}>An account with no activity for this long drops off a Hot 100 list. From 1 to 365.</p>
          {inlineError ? (
            <p role="alert" className="m-0 text-[12.5px] text-destructive">
              {inlineError}
            </p>
          ) : null}
        </div>

        <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
          <legend className={fieldLabel}>Visibility</legend>
          <label className={choice}>
            <input
              type="radio"
              name="hot-visibility"
              checked={visibility === "only_me"}
              onChange={() => setVisibility("only_me")}
              className="size-4"
            />
            Only me
          </label>
          <label className={choice}>
            <input
              type="radio"
              name="hot-visibility"
              checked={visibility === "team"}
              onChange={() => setVisibility("team")}
              className="size-4"
            />
            Team
          </label>
          <p className={help}>Who can see each person&rsquo;s Hot 100 list.</p>
        </fieldset>

        <div className="flex flex-col gap-1">
          <label className={choice}>
            <input type="checkbox" checked={digest} onChange={(event) => setDigest(event.target.checked)} className="size-4" />
            <span className={fieldLabel}>Monday digest in Slack</span>
          </label>
          <p className={help}>Each Monday, send everyone a short Slack note with their list.</p>
        </div>

        {error ? (
          <p role="alert" className="m-0 text-[12.5px] text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-muted/30 px-4 py-2.5">
        {dirty ? <span className="mr-auto text-[12.5px] text-muted-foreground">Unsaved changes</span> : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!dirty || saving}
          onClick={onCancel}
          className="pointer-coarse:min-h-10"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!dirty || !daysValid || saving}
          onClick={onSave}
          className="pointer-coarse:min-h-10"
        >
          Save
        </Button>
      </div>
    </section>
  );
}

export function SettingsView({
  assignment,
  pipelines,
  hot = HOT_DEFAULTS,
}: {
  assignment: LeadAssignmentView;
  pipelines: StageSettings[];
  hot?: HotSettings;
}) {
  const router = useRouter();
  // The card's draft, reset from the server view after each save. `view`
  // tracks the newest `assignment` prop so a server refresh (after a save, or
  // from somewhere else) resets the draft. React 19 lets us keep this in sync
  // during render: when the prop changes, re-seed the state directly.
  const [view, setView] = useState<LeadAssignmentView>(assignment);
  const [draft, setDraft] = useState<AssignmentDraft>(() => draftFromView(assignment));
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<StageSettings | null>(null);

  // When the server hands us a new view, reset the draft. React 19 keeps the
  // first render that calls setState during render; nothing paints with a
  // stale value, and no cascading re-render comes from an effect.
  if (view !== assignment) {
    setView(assignment);
    setDraft(draftFromView(assignment));
    setServerError(null);
  }

  const patch = settingsPatch(draft, view);
  const dirty = patch !== null;
  const inlineError = assignmentError(draft, view);

  function onCancel() {
    setDraft(draftFromView(view));
    setServerError(null);
  }

  async function onSave() {
    setServerError(null);
    const error = assignmentError(draft, view);
    if (error) {
      setServerError(error);
      return;
    }
    if (!patch) return;
    setSaving(true);
    try {
      const result = await saveSettingsRequest(patch);
      if (!result.ok) {
        setServerError(result.error);
        // The settings route hands back `ASSIGNEE_LOST_ACCESS` so the screen
        // opens the person select; the inline error carries the reason.
        return;
      }
      setView(result.data.view);
      setDraft(draftFromView(result.data.view));
      toast.success("Saved.");
      refreshAfterWrite(router);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div>
        <h1 className="m-0 text-[21px] font-semibold">Sales settings</h1>
        <p className="mt-1 text-[13px] text-muted-foreground">Admins only.</p>
      </div>

      <div className="flex flex-col gap-4">
        <section className={CARD}>
          <CardHeader icon={Inbox}>Who gets new leads</CardHeader>
          <LeadAssignmentCard
            view={view}
            draft={draft}
            onDraftChange={setDraft}
            inlineError={serverError ?? inlineError}
          />
          <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-muted/30 px-4 py-2.5">
            {dirty ? <span className="mr-auto text-[12.5px] text-muted-foreground">Unsaved changes</span> : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!dirty || saving}
              onClick={onCancel}
              className="pointer-coarse:min-h-10"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!dirty || saving}
              onClick={onSave}
              className="pointer-coarse:min-h-10"
            >
              Save
            </Button>
          </div>
          {/* The bare rule sentence under the card: who really gets the next lead.
              No "Change it in Sales settings." here, since we are already in it. */}
          <p className="px-4 py-2 text-[12.5px] text-muted-foreground">{assignmentLine(view.effective, false)}</p>
        </section>

        <HotSettingsCard saved={hot} />

        <section className={CARD}>
          <CardHeader icon={Lock}>Rules (always on)</CardHeader>
          <ul className="m-0 flex flex-col gap-1.5 px-4 py-3 text-[13.5px] leading-snug">
            {SALES_RULES.map((rule, index) => (
              <li key={index} className="flex gap-2">
                <CircleAlert aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />
                <span>{rule}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className={CARD}>
          <CardHeader icon={SlidersHorizontal}>Pipelines and stages</CardHeader>
          <ul className="m-0 flex flex-col divide-y">
            {pipelines.map((pipeline) => (
              <li
                key={pipeline.id}
                className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:flex-col max-sm:items-start"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold text-foreground">{pipeline.name}</div>
                  <div className="text-[12.5px] text-muted-foreground">{pipelineLine(pipeline)}</div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`Edit stages for ${pipeline.name}`}
                  onClick={() => setEditing(pipeline)}
                  className="pointer-coarse:min-h-11 max-sm:w-full"
                >
                  Edit stages
                </Button>
              </li>
            ))}
          </ul>
        </section>

        <section className={CARD}>
          <CardHeader icon={DatabaseZap}>Copy from Pipedrive</CardHeader>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:flex-col max-sm:items-start">
            <p className="m-0 min-w-0 flex-1 text-[13.5px] leading-snug">
              Copy organizations, people, deals, leads, activities, notes and files from Pipedrive into the app. Start with a practice run.
            </p>
            <Link
              href="/sales/settings/import"
              aria-label="Open Copy from Pipedrive"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }), "pointer-coarse:min-h-11 max-sm:w-full")}
            >
              Open
            </Link>
          </div>
        </section>

        <section className={CARD}>
          <CardHeader icon={Bot}>Bots</CardHeader>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:flex-col max-sm:items-start">
            <p className="m-0 min-w-0 flex-1 text-[13.5px] leading-snug">
              Let a helper app such as Muse work in Sales for one person, with only the permissions you give it.
            </p>
            <Link
              href="/sales/settings/bots"
              className="inline-flex min-h-8 items-center justify-center rounded-lg border bg-background px-2.5 text-[0.8rem] font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 max-sm:w-full"
            >
              Manage bots
            </Link>
          </div>
        </section>

        <section className={CARD}>
          <CardHeader icon={FlaskConical}>Demo data</CardHeader>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:flex-col max-sm:items-start">
            <p className="m-0 min-w-0 flex-1 text-[13.5px] leading-snug">
              Fill Sales with example practices, people, deals, leads, activities and notes so the team can see how every
              screen works. Everything is clearly marked &ldquo;TEST &rdquo; and can be removed in one click.
            </p>
            <Link
              href="/sales/settings/demo-data"
              className="inline-flex min-h-8 items-center justify-center rounded-lg border bg-background px-2.5 text-[0.8rem] font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 max-sm:w-full"
            >
              Manage demo data
            </Link>
          </div>
        </section>
      </div>

      {editing ? (
        <StageEditorDialog
          pipeline={editing}
          open={editing !== null}
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          onSaved={() => refreshAfterWrite(router)}
        />
      ) : null}
    </div>
  );
}
