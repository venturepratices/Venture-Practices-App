import { notFound } from "next/navigation";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";

import { canAccessClient, canUseCapability } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { OrderForm } from "@/components/orders/order-form";
import { NewOrderStart } from "@/components/orders/new-order-start";
import type { OrderTemplateField } from "@/lib/validations/order-template";
import type { Service } from "@/lib/validations/client-order";

export default async function NewClientOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<{ fromOrderId?: string }>;
}) {
  const { clientId } = await params;
  if (!(await canAccessClient(clientId))) notFound();
  const { fromOrderId } = await searchParams;
  if (!(await canUseCapability("canManageOrders"))) notFound();

  const [client, source, templates] = await Promise.all([
    prisma.client.findUnique({ where: { id: clientId }, select: { id: true, name: true } }),
    fromOrderId ? prisma.clientOrder.findFirst({ where: { id: fromOrderId, clientId } }) : Promise.resolve(null),
    fromOrderId ? Promise.resolve([]) : prisma.orderTemplate.findMany({ orderBy: { name: "asc" } }),
  ]);
  if (!client) notFound();
  // A fromOrderId was given but doesn't belong to this client — don't silently
  // fall through to a blank "new order" form for the wrong intent.
  if (fromOrderId && !source) notFound();

  // Whether this is a Change Order is decided purely by whether a specific
  // source document was given — never by whether the client already has other
  // orders. That's what lets "Add Order" always start a brand-new, independent
  // order line instead of silently amending whatever's currently active.
  const isChangeOrder = !!source;

  return (
    <div className="max-w-2xl">
      <Link href={`/clients/${clientId}/orders`} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeft className="size-4" />
        Orders
      </Link>
      <h2 className="mt-2 text-lg font-semibold">{isChangeOrder ? "New Change Order" : "New Order"}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {isChangeOrder
          ? `Amends "${source!.title || "Untitled order"}" with a new full snapshot for that order line — other active orders for this client are unaffected.`
          : "Creates a new, independent order for this client — any existing active orders are left exactly as they are."}
      </p>

      <div className="mt-6">
        {isChangeOrder ? (
          <OrderForm
            clientId={clientId}
            fromOrderId={fromOrderId ?? null}
            templateFields={(source!.customFieldValues as unknown as OrderTemplateField[] | undefined) ?? []}
            initialServices={(source?.services as unknown as Service[]) ?? []}
            initialAdBudgetCents={source?.adBudgetCents ?? null}
            initialNotes={source?.notes ?? ""}
            initialCustomFieldValues={
              (source?.customFieldValues as unknown as { key: string; value: string | null }[] | undefined) ?? []
            }
          />
        ) : (
          <NewOrderStart
            clientId={clientId}
            templates={templates.map((t) => ({
              id: t.id,
              name: t.name,
              customFields: t.customFields as unknown as OrderTemplateField[],
            }))}
          />
        )}
      </div>
    </div>
  );
}
