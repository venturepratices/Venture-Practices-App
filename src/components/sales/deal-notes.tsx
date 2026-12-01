"use client";

import { useId, useState } from "react";

import { dayLabel } from "@/lib/sales/format";
import { linkifyParts } from "@/lib/sales/linkify";
import { RELATED_NOTE_LABELS, type RelatedNote } from "@/lib/sales/related-notes";
import { Button } from "@/components/ui/button";
import { SECTION_HEADING } from "@/components/sales/next-steps";

// The deal panel's Notes: the deal's own notes plus those on its practice and
// its person, newest first, each tagged with where it lives. Read-only; a note
// is edited from the History line (deal notes) or the practice/person panel.
// Links in the text are real links; the text itself is never put in as HTML.

const NOTES_SHOWN = 3;

export function DealNotes({ notes, now }: { notes: RelatedNote[]; now: Date }) {
  const id = useId();
  const [showAll, setShowAll] = useState(false);
  if (notes.length === 0) return null;
  const visible = showAll ? notes : notes.slice(0, NOTES_SHOWN);

  return (
    <section aria-labelledby={`${id}-heading`} className="grid gap-2">
      <h3 id={`${id}-heading`} className={SECTION_HEADING}>
        Notes
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {visible.map((note) => (
          <li key={note.id} className="min-w-0 rounded-[9px] border bg-amber-50/60 px-2.5 py-2 text-[13px] dark:bg-amber-950/20">
            <p className="m-0 mb-1 text-xs text-muted-foreground">
              {note.authorName} · {dayLabel(new Date(note.createdAt), now)} · {RELATED_NOTE_LABELS[note.source]}
            </p>
            <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
              {linkifyParts(note.body).map((part, index) =>
                part.type === "link" ? (
                  <a
                    key={index}
                    href={part.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded-sm font-medium text-cyan-700 underline underline-offset-2 outline-none hover:decoration-current focus-visible:ring-3 focus-visible:ring-ring/50 dark:text-sky-300"
                  >
                    {part.text}
                  </a>
                ) : (
                  part.text
                ),
              )}
            </p>
          </li>
        ))}
      </ul>
      {!showAll && notes.length > NOTES_SHOWN ? (
        <Button type="button" variant="ghost" size="sm" onClick={() => setShowAll(true)} className="justify-self-start pointer-coarse:min-h-10">
          Show all {notes.length} notes
        </Button>
      ) : null}
    </section>
  );
}
