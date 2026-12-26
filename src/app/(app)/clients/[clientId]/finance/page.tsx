import { notFound } from "next/navigation";

import { canAccessClient } from "@/lib/permissions";

export default async function ClientFinancePage({ params }: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  if (!(await canAccessClient(clientId))) notFound();

  return (
    <div>
      <h2 className="text-lg font-semibold">Finance</h2>
      <p className="mt-1 text-muted-foreground">Coming in a future phase: retainer, invoicing, and payment tracking.</p>
    </div>
  );
}
