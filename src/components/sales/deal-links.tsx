"use client";

import { useId, useState } from "react";
import { ExternalLink, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { addDealLinkRequest, removeDealLinkRequest } from "@/lib/sales/api-client";
import { DEAL_LINK_LABEL_MAX, DEAL_LINK_PRESET_LABELS, DEAL_LINK_URL_MAX } from "@/lib/sales/constants";
import type { PanelLink } from "@/lib/sales/deal-panel";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SECTION_HEADING } from "@/components/sales/next-steps";
import { MUTED_TEXT } from "@/components/sales/sales-pills";

// The deal panel's "Documents" section: the Drive folder, buyer notes, deck,
// talk track, analysis and signed agreement pinned to a deal card, each a plain
// https link that opens in a new tab. The deal owner or an admin pins and
// removes them; everyone else who can see the deal can open them. Only the
// address is stored, never the file. A removed link leaves the list and keeps
// a record in History.

/** The "Other" choice in the label picker: the person types their own label. */
const OTHER = "__other__";

const SELECT_CLASS =
  "min-h-9 w-full rounded-lg border border-input bg-background px-2.5 text-[13px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-10";

export function DealLinks({
  dealId,
  links,
  canEdit,
  onChanged,
}: {
  dealId: string;
  links: PanelLink[];
  /** The deal owner or an admin. Drives the add form and the Remove buttons. */
  canEdit: boolean;
  /** After a link is added or removed: reload the panel. */
  onChanged: () => void;
}) {
  const headingId = useId();
  const [removingId, setRemovingId] = useState<string | null>(null);

  async function remove(link: PanelLink) {
    if (removingId) return;
    setRemovingId(link.id);
    const result = await removeDealLinkRequest(dealId, link.id);
    setRemovingId(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast("Document removed.");
    onChanged();
  }

  return (
    <section aria-labelledby={headingId} className="grid gap-2">
      <h3 id={headingId} className={SECTION_HEADING}>
        Documents
      </h3>

      {links.length === 0 ? (
        <p className={cn("m-0 rounded-[9px] border border-dashed bg-muted/30 px-3 py-3 text-[13px]", MUTED_TEXT)}>
          {canEdit
            ? "No documents pinned yet. Pin the Drive client folder, buyer notes, deck or talk track."
            : "No documents pinned yet."}
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-1.5 p-0">
          {links.map((link) => (
            <li key={link.id} className="flex min-w-0 items-center gap-2 rounded-[9px] border bg-card px-3 py-2 text-[13px]">
              <div className="min-w-0 flex-1">
                <p className="m-0 truncate font-semibold">{link.label}</p>
                <p className={cn("m-0 truncate text-xs", MUTED_TEXT)}>{link.url}</p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="shrink-0 pointer-coarse:min-h-10"
                nativeButton={false}
                render={
                  <a href={link.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${link.label} in a new tab`} />
                }
              >
                <ExternalLink aria-hidden="true" />
                Open
              </Button>
              {canEdit ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void remove(link)}
                  disabled={removingId !== null}
                  aria-label={`Remove ${link.label}`}
                  className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:min-h-10"
                >
                  <Trash2 aria-hidden="true" />
                  <span className="sr-only">Remove</span>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canEdit ? <AddLinkForm dealId={dealId} onChanged={onChanged} /> : null}

      <p className={cn("m-0 text-xs", MUTED_TEXT)}>Exact sent version attaches at each stage.</p>
    </section>
  );
}

/** The label picker (presets, or Other for free text) and the https address, then "Pin document". */
function AddLinkForm({ dealId, onChanged }: { dealId: string; onChanged: () => void }) {
  const id = useId();
  const errorId = `${id}-error`;
  const [preset, setPreset] = useState<string>(DEAL_LINK_PRESET_LABELS[0]);
  const [custom, setCustom] = useState("");
  const [url, setUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const label = preset === OTHER ? custom.trim() : preset;
    if (!label) {
      setError("Enter a label.");
      return;
    }
    setSaving(true);
    setError(null);
    const result = await addDealLinkRequest(dealId, { label, url: url.trim() });
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    toast("Document pinned.");
    setUrl("");
    setCustom("");
    onChanged();
  }

  return (
    <form onSubmit={(event) => void submit(event)} aria-busy={saving || undefined} className="grid gap-2 rounded-[9px] border bg-muted/20 p-2.5">
      <div className="grid gap-2 sm:grid-cols-2">
        <select
          aria-label="Document label"
          value={preset}
          onChange={(event) => setPreset(event.target.value)}
          disabled={saving}
          className={SELECT_CLASS}
        >
          {DEAL_LINK_PRESET_LABELS.map((label) => (
            <option key={label} value={label}>
              {label}
            </option>
          ))}
          <option value={OTHER}>Other&hellip;</option>
        </select>
        {preset === OTHER ? (
          <Input
            aria-label="Custom label"
            placeholder="Label"
            maxLength={DEAL_LINK_LABEL_MAX}
            autoComplete="off"
            value={custom}
            disabled={saving}
            onChange={(event) => setCustom(event.target.value)}
            className="h-9 pointer-coarse:h-10"
          />
        ) : null}
      </div>
      <Input
        type="url"
        inputMode="url"
        aria-label="Document link"
        placeholder="https://drive.google.com/..."
        maxLength={DEAL_LINK_URL_MAX}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={error !== null || undefined}
        aria-describedby={error ? errorId : undefined}
        value={url}
        disabled={saving}
        onChange={(event) => {
          setUrl(event.target.value);
          if (error) setError(null);
        }}
        className="h-9 pointer-coarse:h-10"
      />
      {error ? (
        <p id={errorId} role="alert" className="m-0 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" size="sm" disabled={saving || url.trim() === ""} className="justify-self-start pointer-coarse:min-h-10">
        <Plus aria-hidden="true" />
        Pin document
      </Button>
    </form>
  );
}
