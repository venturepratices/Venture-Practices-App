import { requireSalesPage } from "@/lib/sales/page-gate";
import { loadHotListView } from "@/lib/sales/hot-100/view";
import { HotHundredView } from "@/components/sales/hot-hundred-view";

// Your Hot 100: a personal, ranked list of the deals and leads to work first.
// Anyone with Sales access has one. Gated here as well as in the Sales layout.
export default async function HotHundredPage() {
  const actor = await requireSalesPage();
  const data = await loadHotListView(actor, new Date());
  return <HotHundredView data={data} viewer={{ userId: actor.userId, isAdmin: actor.isAdmin }} />;
}
