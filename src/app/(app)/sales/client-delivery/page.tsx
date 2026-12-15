import { Truck } from "lucide-react";

import { loadClientDeliveryBoard } from "@/lib/sales/client-delivery";
import { requireSalesPage } from "@/lib/sales/page-gate";
import { EmptyState } from "@/components/ui/empty-state";
import { ClientDeliveryView } from "@/components/sales/client-delivery-view";

// Robert's Client Delivery board (docs/superpowers/plans/2026-12-15-client-
// delivery-tracker-scope.md): one card per client in delivery, bucketed by
// how urgent its In-Home Week date is rather than by production stage.
export default async function ClientDeliveryPage() {
  const actor = await requireSalesPage();
  const now = new Date();
  const data = await loadClientDeliveryBoard(actor, now);

  if (!data) {
    return (
      <EmptyState
        icon={Truck}
        title="Client Delivery isn't set up yet"
        description="Sales needs its pipelines before Client Delivery can show any cards. Ask an admin to run the Sales setup."
      />
    );
  }

  return <ClientDeliveryView data={data} viewer={{ userId: actor.userId, isAdmin: actor.isAdmin }} />;
}
