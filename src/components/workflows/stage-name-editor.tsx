"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { Input } from "@/components/ui/input";

type ExistingStage = { name: string; description: string | null };

/**
 * Click-to-edit for one stage's name on a live workflow instance. Enter blurs
 * the input (one commit path) and Escape resets the draft before closing, so
 * the blur that follows is a same-value no-op — same pattern as the sales
 * contact card's inline editor. Renaming is optimistic: the new name shows
 * right away, and a failed PATCH reverts it and surfaces a brief error
 * instead of reopening the editor. Sends the full stages array (this route
 * is a full-array replace), so `existingStages` must be every stage in order.
 */
export function StageNameEditor({
  instanceId,
  stageIndex,
  existingStages,
}: {
  instanceId: string;
  stageIndex: number;
  existingStages: ExistingStage[];
}) {
  const stage = existingStages[stageIndex];
  const [name, setName] = useState(stage.name);
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(stage.name);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isEditing]);

  async function commit() {
    const trimmed = draft.trim();
    setIsEditing(false);
    if (!trimmed || trimmed === name) return;

    const previous = name;
    setName(trimmed);
    setError(null);

    const stages = existingStages.map((s, index) => (index === stageIndex ? { name: trimmed, description: s.description } : s));
    const response = await fetch(`/api/workflows/${instanceId}/stages`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stages }),
    });

    if (response.ok) {
      startTransition(() => router.refresh());
    } else {
      const data = await response.json().catch(() => null);
      setName(previous);
      setError(data?.error ?? "Couldn't rename that stage.");
    }
  }

  function startEditing() {
    setDraft(name);
    setError(null);
    setIsEditing(true);
  }

  if (!isEditing) {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <p
          role="button"
          tabIndex={0}
          onClick={startEditing}
          onKeyDown={(event) => {
            if (event.key === "Enter") startEditing();
          }}
          className="-mx-1.5 -my-1 rounded-md px-1.5 py-1 text-base font-bold text-foreground hover:bg-muted"
        >
          {name}
        </p>
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </div>
    );
  }

  return (
    <Input
      ref={inputRef}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setDraft(name);
          setIsEditing(false);
        }
      }}
      disabled={isPending}
      className="h-8 w-56 text-base font-bold"
    />
  );
}
