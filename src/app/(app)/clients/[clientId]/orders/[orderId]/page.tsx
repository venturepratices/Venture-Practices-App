import { notFound } from "next/navigation";
import Link from "next/link";
import { ChevronLeft, CornerDownRight, Download, FilePlus2 } from "lucide-react";

import { canAccessClient, canUseCapability } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { cn, formatCurrency, formatDateTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { StatusPillBase } from "@/components/ui/status-pill";
import { TruncateTooltip } from "@/components/ui/truncate-tooltip";
import type { Service } from "@/lib/validations/client-order";

const SERVICE_STATUS_TONE = { ACTIVE: "success", PAUSED: "warning", CANCELLED: "neutral" } as const;
const SERVICE_STATUS_LABEL = { ACTIVE: "Active", PAUSED: "Paused", CANCELLED: "Cancelled" } as const;

export default async function ClientOrderDetailPage({
  params,
}: {
  params: Promise<{ clientId: string; orderId: string }>;
}) {
  const { clientId, orderId } = await params;
  if (!(await canAccessClient(clientId))) notFound();
  if (!(await canUseCapability("canViewOrders"))) notFound();
  const canManage = await canUseCapability("canManageOrders");

  const order = await prisma.clientOrder.findFirst({
    where: { id: orderId, clientId },
    include: { client: { select: { name: true } }, createdBy: { select: { name: true } } },
  });
  if (!order) notFound();

  // Every document that shares this order's lineage (the root plus every
  // Change Order made against it), so the whole version history can be
  // walked from any point in the chain — not just forward from the root.
  const rootId = order.rootOrderId ?? order.id;
  const history = await prisma.clientOrder.findMany({
    where: { clientId, OR: [{ id: rootId }, { rootOrderId: rootId }] },
    orderBy: { sequenceNumber: "asc" },
  });
  const parent = order.parentOrderId ? history.find((h) => h.id === order.parentOrderId) : null;

  const services = order.services as unknown as Service[];
  const customFieldValues = order.customFieldValues as unknown as { key: string; label: string; value: string | null }[];
  const activeTotalCents = services.filter((s) => s.status === "ACTIVE").reduce((sum, s) => sum + s.feeCents, 0);

  return (
    <div className="max-w-2xl">
      <Link href={`/clients/${clientId}/orders`} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeft className="size-4" />
        Orders
      </Link>

      <Card className="mt-4" size="lg">
      <CardContent>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold">{order.title || "Untitled order"}</h2>
            <p className="text-sm text-muted-foreground">{order.client.name}</p>
            {parent ? (
              <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                <CornerDownRight className="size-3 shrink-0" />
                Amended from{" "}
                <Link href={`/clients/${clientId}/orders/${parent.id}`} className="text-primary underline-offset-4 hover:underline">
                  {parent.title || "Untitled order"}
                </Link>
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="outline"
              render={
                <a href={`/api/client-orders/${order.id}/pdf`} download>
                  <Download className="size-4" />
                  Download PDF
                </a>
              }
            />
            {canManage ? (
              <Button
                render={
                  <Link href={`/clients/${clientId}/orders/new?fromOrderId=${order.id}`}>
                    <FilePlus2 className="size-4" />
                    Change Order
                  </Link>
                }
              />
            ) : null}
          </div>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {formatDateTime(order.createdAt)}
          {order.createdBy ? ` · Created by ${order.createdBy.name}` : ""}
          {order.sourceTemplateName ? ` · Started from "${order.sourceTemplateName}" template` : ""}
        </p>

        <div className="mt-6">
          <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Services</p>
          <div className="mt-2 divide-y rounded-lg border">
            {services.map((service, i) => (
              <div key={i} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <TruncateTooltip text={service.name} className="min-w-0" />
                <div className="flex shrink-0 items-center gap-3">
                  <span className="text-muted-foreground">{formatCurrency(service.feeCents)}/mo</span>
                  <StatusPillBase tone={SERVICE_STATUS_TONE[service.status]} label={SERVICE_STATUS_LABEL[service.status]} />
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2 text-right text-sm font-medium">Total (active): {formatCurrency(activeTotalCents)}/mo</p>
        </div>

        {order.adBudgetCents != null ? (
          <div className="mt-6">
            <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Ad Budget</p>
            <p className="mt-1 text-sm">{formatCurrency(order.adBudgetCents)}/mo</p>
          </div>
        ) : null}

        {customFieldValues.length > 0 ? (
          <div className="mt-6">
            <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Additional Details</p>
            <div className="mt-2 space-y-1.5">
              {customFieldValues.map((field) => (
                <div key={field.key} className="flex gap-3 text-sm">
                  <span className="w-40 shrink-0 font-medium">{field.label}</span>
                  <span className="text-muted-foreground">{field.value ?? "—"}</span>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {order.notes ? (
          <div className="mt-6">
            <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Notes</p>
            <p className="mt-1 whitespace-pre-wrap text-sm">{order.notes}</p>
          </div>
        ) : null}

        {history.length > 1 ? (
          <div className="mt-6">
            <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Version history</p>
            <div className="mt-2 divide-y rounded-lg border">
              {history.map((doc, i) => {
                const isCurrentView = doc.id === order.id;
                const isLatest = i === history.length - 1;
                return (
                  <Link
                    key={doc.id}
                    href={`/clients/${clientId}/orders/${doc.id}`}
                    className={cn(
                      "flex items-center justify-between gap-3 px-3 py-2 text-sm transition-colors hover:bg-muted",
                      isCurrentView && "bg-muted/60"
                    )}
                  >
                    <span className="min-w-0 truncate">
                      {doc.title || "Untitled order"}
                      {isCurrentView ? <span className="ml-2 text-xs text-muted-foreground">(viewing)</span> : null}
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                      {isLatest ? (
                        <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary">
                          Current
                        </span>
                      ) : null}
                      <span className="whitespace-nowrap text-xs text-muted-foreground">{formatDateTime(doc.createdAt)}</span>
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>
        ) : null}
      </CardContent>
      </Card>
    </div>
  );
}
