import { notFound } from "next/navigation";

import { requireSalesPage } from "@/lib/sales/page-gate";
import { loadLatestPullRun } from "@/lib/sales/pipedrive/file-pull";
import { loadImportStatus } from "@/lib/sales/pipedrive/status";
import { FilePullPanel } from "@/components/sales/file-pull-panel";
import { ImportView } from "@/components/sales/import-view";

// Copy from Pipedrive: admins only. Gated here as well as in the Sales layout
// (layouts do not re-run on navigation). A non-admin Sales user gets a real
// 404, so no `loading.tsx` sits next to this file. Loading the page reads the
// database only; it never calls Pipedrive.
export default async function PipedriveImportPage() {
  const actor = await requireSalesPage();
  if (!actor.isAdmin) notFound();

  const [status, pull] = await Promise.all([loadImportStatus(), loadLatestPullRun()]);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ImportView initial={status} />
      <FilePullPanel initial={pull} />
    </div>
  );
}
