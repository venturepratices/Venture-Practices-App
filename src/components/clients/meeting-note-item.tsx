"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RichTextContent } from "@/components/ui/rich-text-content";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { SimpleMarkdown } from "@/components/ui/simple-markdown";
import { TruncateTooltip } from "@/components/ui/truncate-tooltip";
import { formatCalendarDate } from "@/lib/utils";

type Props = {
  clientId: string;
  meetingNote: {
    id: string;
    title: string;
    meetingDate: string | Date;
    transcript: string;
    summary: string | null;
    author: { name: string } | null;
  };
  delayMs?: number;
};

export function MeetingNoteItem({ clientId, meetingNote, delayMs }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);

  async function remove() {
    if (!window.confirm("Delete this meeting note? This can't be undone.")) return;
    const response = await fetch(`/api/clients/${clientId}/meetings/${meetingNote.id}`, { method: "DELETE" });
    if (response.ok) {
      setOpen(false);
      router.refresh();
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        style={{ animationDelay: delayMs ? `${delayMs}ms` : undefined }}
        className="flex w-full animate-in items-center gap-3 px-4 py-3 text-left text-sm fade-in slide-in-from-bottom-1 transition-colors duration-300 hover:bg-muted/50"
      >
        <TruncateTooltip text={meetingNote.title} className="w-48 shrink-0 font-medium" />
        <TruncateTooltip
          text={meetingNote.author?.name ? `Added by ${meetingNote.author.name}` : ""}
          className="min-w-0 flex-1 text-muted-foreground"
        />
        <span className="shrink-0 text-xs text-muted-foreground">{formatCalendarDate(meetingNote.meetingDate)}</span>
      </button>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setShowTranscript(false);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <div className="flex items-center justify-between gap-2">
              <DialogTitle>{meetingNote.title}</DialogTitle>
              <div className="mr-6 flex shrink-0 items-center gap-1">
                <TooltipProvider delay={300}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button variant="ghost" size="icon-sm" aria-label="Delete meeting note" onClick={remove} />
                      }
                    >
                      <Trash2 className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent>Delete meeting note</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {formatCalendarDate(meetingNote.meetingDate)}
              {meetingNote.author?.name ? ` · added by ${meetingNote.author.name}` : ""}
            </p>
          </DialogHeader>

          {meetingNote.summary ? (
            <>
              <SimpleMarkdown text={meetingNote.summary} className="space-y-1 text-muted-foreground" />
              <button
                type="button"
                onClick={() => setShowTranscript((value) => !value)}
                className="mt-2 text-left text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
              >
                {showTranscript ? "Hide transcript" : "Show full transcript"}
              </button>
              {showTranscript ? (
                <RichTextContent
                  html={meetingNote.transcript}
                  className="mt-1.5 whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs text-muted-foreground"
                />
              ) : null}
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground/70 italic">No AI summary — showing the saved transcript.</p>
              <RichTextContent
                html={meetingNote.transcript}
                className="mt-1.5 whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs text-muted-foreground"
              />
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
