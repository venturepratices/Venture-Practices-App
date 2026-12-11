"use client";

import { RefreshCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTransition } from "react";

import { Button } from "@/components/ui/button";
import { TOUCH_TALL } from "@/components/ops/backups/ui-bits";
import { cn } from "@/lib/utils";

/**
 * Reads the page's data again. It is a button on purpose: the page never refreshes by itself, because every
 * load asks Google Drive a couple of hundred questions.
 */
export function RefreshButton({ label = "Refresh", className }: { label?: string; className?: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(TOUCH_TALL, className)}
      disabled={pending}
      aria-busy={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      <RefreshCcw className={pending ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden="true" />
      <span>{pending ? "Refreshing..." : label}</span>
    </Button>
  );
}
