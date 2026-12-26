"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";

// The error.tsx screen for staff, portal and review pages: shown in place of a
// page that failed to load (the layout around it stays). Reports to Sentry and
// offers a retry. Never prints the error itself, since clients and guests see it.
export function PageError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-16 text-center">
      <h1 className="text-lg font-semibold">Something went wrong</h1>
      <p className="text-sm text-muted-foreground">This page could not load. Please try again.</p>
      <Button className="pointer-coarse:min-h-10" onClick={() => unstable_retry()}>
        Try again
      </Button>
    </div>
  );
}
