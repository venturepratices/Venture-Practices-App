import { requireSalesPage } from "@/lib/sales/page-gate";
import { HotHundredGuide } from "@/components/sales/hot-100-guide";

// A static walkthrough of Hot 100, with worked examples and scenarios. No data
// to load — gated the same as every Sales page, open to any Sales user (not
// admin-only), so Ben and Robert can both read it.
export default async function HotHundredGuidePage() {
  await requireSalesPage();
  return <HotHundredGuide />;
}
