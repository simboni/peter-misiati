import { and, eq, desc, sql } from "drizzle-orm";
import { requireOrg } from "@/server/org";
import { schema } from "@/server/db";
import { MONEY_INVOICE_SQL } from "@/server/invoice-ledger";
import { PageHeader, EmptyState } from "@/components/page-header";
import { ClientListView } from "@/components/client-list-view";

export const metadata = { title: "Clients" };

export default async function ClientsPage() {
  const { db, organizationId } = await requireOrg();
  const [clients, balances] = await Promise.all([
    db
      .select()
      .from(schema.client)
      .where(eq(schema.client.organizationId, organizationId))
      .orderBy(desc(schema.client.createdAt)),
    // What each client still owes, on the same rule as the dashboard.
    db
      .select({
        clientId: schema.invoice.clientId,
        owed: sql<number>`COALESCE(SUM(${schema.invoice.balanceDue}), 0)`,
        open: sql<number>`COUNT(*)`,
      })
      .from(schema.invoice)
      .where(
        and(
          eq(schema.invoice.organizationId, organizationId),
          eq(schema.invoice.type, "invoice"),
          sql`${MONEY_INVOICE_SQL}`,
          sql`${schema.invoice.balanceDue} > 0`,
        ),
      )
      .groupBy(schema.invoice.clientId),
  ]);
  const owedBy = new Map(balances.map((b) => [b.clientId, { owed: Number(b.owed), open: Number(b.open) }]));

  const shaped = clients.map((c) => ({
    id: c.id,
    name: c.name,
    contact: c.email || c.phone || c.contactPerson || "",
    kraPin: c.kraPin || "",
    currency: c.currency,
    phone: c.phone || "",
    owed: owedBy.get(c.id)?.owed ?? 0,
    openCount: owedBy.get(c.id)?.open ?? 0,
  }));

  return (
    <div>
      <PageHeader
        title="Clients"
        subtitle="The people and businesses you invoice."
        action={{ href: "/clients/new", label: "Add client" }}
      />
      {shaped.length === 0 ? (
        <EmptyState
          title="No clients yet"
          body="Add your first client to start sending quotations and invoices."
          action={{ href: "/clients/new", label: "Add client" }}
        />
      ) : (
        <ClientListView rows={shaped} />
      )}
    </div>
  );
}
