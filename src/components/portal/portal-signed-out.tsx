import { signOut } from "@/lib/auth";
import { Button } from "@/components/ui/button";

/**
 * Shown when the browser still holds a client login that no longer counts:
 * the login was removed, or its password was changed since. A redirect to
 * /login would loop (the proxy sends a logged-in visitor straight back to
 * /portal), so the old login has to be cleared by signing out first.
 */
export function PortalSignedOut() {
  return (
    <main className="flex min-h-[60vh] flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-2xl font-semibold">Please sign in again</h1>
      <p className="max-w-md text-muted-foreground">
        This login was removed or its password was changed. If you can&apos;t sign back in, ask your Venture Practices contact.
      </p>
      <form
        action={async () => {
          "use server";
          await signOut({ redirectTo: "/login" });
        }}
      >
        <Button type="submit">Go to sign in</Button>
      </form>
    </main>
  );
}
