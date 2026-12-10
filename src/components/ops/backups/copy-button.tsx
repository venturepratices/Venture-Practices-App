"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { COPY_FAILED_TEXT, copyText, createCopyFeedback, type CopyState } from "@/components/ops/backups/copy-text";
import { TOUCH_TALL } from "@/components/ops/backups/ui-bits";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * "Copy" for a piece of text that is shown on the page (the backup account's e-mail, the restore command). The
 * label turns into "Copied" for a moment, only when the text really reached the clipboard. When the browser
 * refuses both ways, a calm line says so and the text stays on screen to select by hand. The status line next to
 * the button is always there, so a screen reader hears either message when it is added.
 */
export function CopyButtonView({ state, what, className, onCopy }: { state: CopyState; what: string; className?: string; onCopy: () => void }) {
  const copied = state === "copied";
  return (
    <>
      <Button type="button" variant="outline" size="sm" className={cn(TOUCH_TALL, className)} onClick={onCopy} aria-label={`Copy ${what}`}>
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </Button>
      <span role="status" className={state === "failed" ? "basis-full text-left text-xs leading-4 font-normal text-muted-foreground" : "sr-only"}>
        {copied ? `Copied ${what}` : state === "failed" ? COPY_FAILED_TEXT : ""}
      </span>
    </>
  );
}

export function CopyButton({ text, what, className }: { text: string; what: string; className?: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const latest = useRef(text);
  useEffect(() => {
    latest.current = text;
  }, [text]);
  const feedback = useRef<ReturnType<typeof createCopyFeedback> | null>(null);

  useEffect(() => {
    const created = createCopyFeedback({ copy: () => copyText(latest.current), onChange: setState });
    feedback.current = created;
    return () => {
      created.dispose();
      feedback.current = null;
    };
  }, []);

  return <CopyButtonView state={state} what={what} className={className} onCopy={() => void feedback.current?.press()} />;
}
