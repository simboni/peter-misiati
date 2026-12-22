"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { SubmitButton } from "./submit-button";
import { deleteClientAction } from "@/server/actions/clients";

type Row = {
  id: string;
  name: string;
  contact: string;
  kraPin: string;
  currency: string;
  phone: string;
  owed: number;
  openCount: number;
};

function fmt(minor: number, cur: string) {
  return `${cur} ${(minor / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function ClientListView({ rows }: { rows: Row[] }) {
  const [q, setQ] = useState("");

  const filtered = useMemo(() => {
    const n = q.trim().toLowerCase();
    if (!n) return rows;
    return rows.filter((r) => `${r.name} ${r.contact} ${r.kraPin}`.toLowerCase().includes(n));
  }, [rows, q]);

  return (
    <div className="space-y-3">
      <div className="card p-3">
        <div className="relative">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted">
            <circle cx="11" cy="11" r="7" /><path d="M21 21l-4-4" strokeLinecap="round" />
          </svg>
          <input className="input pl-9" placeholder="Search name, contact or KRA PIN…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      <div className="px-1 text-xs text-muted">Showing {filtered.length} of {rows.length}</div>

      {/* Phone: one grouped list. Who owes you is the headline; call and
          WhatsApp are one tap (48px targets). Edit / statement / delete live
          on the client screen the row opens, so nothing here is a tiny link. */}
      <div className="card divide-y divide-line overflow-hidden md:hidden">
        {filtered.map((r) => {
          const digits = r.phone.replace(/[^0-9+]/g, "");
          const wa = r.phone.replace(/[^0-9]/g, "");
          return (
            <div key={r.id} className="flex items-center gap-3 px-3 py-2.5">
              <Link href={`/clients/${r.id}`} className="tp-press flex min-w-0 flex-1 items-center gap-3 py-1">
                <span aria-hidden className={`grid h-10 w-10 shrink-0 place-items-center rounded-full text-sm font-bold ${r.owed > 0 ? "tp-tint-warn" : "tp-tint-brand"}`}>
                  {r.name.trim().charAt(0).toUpperCase() || "?"}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold text-ink">{r.name}</span>
                  <span className="block truncate text-xs text-muted">
                    {r.owed > 0 ? (
                      <span className="tp-amt tp-text-warn font-semibold">Owes {fmt(r.owed, r.currency)}</span>
                    ) : (
                      r.contact || "No balance"
                    )}
                    {r.openCount > 0 && <> · {r.openCount} open</>}
                  </span>
                </span>
              </Link>
              {digits && (
                <a href={`tel:${digits}`} aria-label={`Call ${r.name}`} className="tp-press grid h-11 w-11 shrink-0 place-items-center rounded-full bg-canvas text-ink">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5" aria-hidden><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" strokeLinejoin="round" /></svg>
                </a>
              )}
              {wa && (
                <a href={`https://wa.me/${wa}`} target="_blank" rel="noopener noreferrer" aria-label={`WhatsApp ${r.name}`} className="tp-press grid h-11 w-11 shrink-0 place-items-center rounded-full tp-tint-good">
                  <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2Zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.2-.4.7-1.4.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.2.6a2.7 2.7 0 0 0 1.8-1.2 2.2 2.2 0 0 0 .1-1.3c0-.1-.2-.2-.4-.3Z" /></svg>
                </a>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && (
          <div className="p-6 text-center text-sm text-muted">No clients match your search.</div>
        )}
      </div>

      <div className="card overflow-x-auto hidden md:block">
        <table className="w-full min-w-[560px]">
          <thead className="border-b border-line">
            <tr>
              <th className="th">Name</th>
              <th className="th">Contact</th>
              <th className="th">KRA PIN</th>
              <th className="th">Currency</th>
              <th className="th w-24 text-right"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {filtered.map((c) => (
              <tr key={c.id} className="hover:bg-canvas">
                <td className="td font-medium"><Link href={`/clients/${c.id}`} className="hover:text-brand-700">{c.name}</Link></td>
                <td className="td text-muted">{c.contact || "—"}</td>
                <td className="td text-muted">{c.kraPin || "—"}</td>
                <td className="td text-muted">{c.currency}</td>
                <td className="td">
                  <div className="flex items-center justify-end gap-1">
                    <Link href={`/clients/${c.id}/statement`} className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-canvas hover:text-ink">Statement</Link>
                    <Link href={`/clients/${c.id}`} className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-canvas hover:text-ink">Edit</Link>
                    <form action={deleteClientAction} onSubmit={(e) => { if (!confirm("Delete this client?")) e.preventDefault(); }}>
                      <input type="hidden" name="id" value={c.id} />
                      <SubmitButton className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-red-50 hover:text-red-600" pendingText="Deleting…">Delete</SubmitButton>
                    </form>
                  </div>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr><td className="td text-muted" colSpan={5}>No clients match your search.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
