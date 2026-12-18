"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { formatMoney } from "@/server/money";
import { SubmitButton } from "./submit-button";
import { deleteExpenseAction } from "@/server/actions/expenses";
import { PhoneList, PhoneRow, StatusChips } from "./phone-list";
import { RowMenu, MenuIcon, MenuDelete, menuItem } from "./row-menu";

type Row = {
  id: string;
  date: string;
  issueMs: number;
  category: string;
  payee: string;
  description: string;
  amount: number;
  currency: string;
};

export function ExpenseListView({ rows }: { rows: Row[] }) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("all");

  const cats = useMemo(
    () => Array.from(new Set(rows.map((r) => r.category).filter((c) => c && c !== "—"))).sort(),
    [rows],
  );

  const filtered = useMemo(() => {
    const n = q.trim().toLowerCase();
    return rows.filter((r) => {
      if (cat !== "all" && r.category !== cat) return false;
      if (n && !`${r.description} ${r.payee} ${r.category}`.toLowerCase().includes(n)) return false;
      return true;
    });
  }, [rows, q, cat]);

  const total = filtered.reduce((s, r) => s + r.amount, 0);
  const cur = rows[0]?.currency ?? "KES";

  return (
    <div className="space-y-3">
      <div className="card p-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted">
              <circle cx="11" cy="11" r="7" /><path d="M21 21l-4-4" strokeLinecap="round" />
            </svg>
            <input className="input pl-9" placeholder="Search description, payee or category…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <StatusChips
            label="Filter by category"
            options={[{ value: "all", label: "All" }, ...cats.map((c) => ({ value: c, label: c }))]}
            value={cat}
            onChange={setCat}
          />
          <select className="input hidden sm:block sm:w-auto" value={cat} onChange={(e) => setCat(e.target.value)}>
            <option value="all">All categories</option>
            {cats.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
      </div>

      <div className="flex items-center justify-between px-1 text-xs text-muted">
        <span>Showing {filtered.length} of {rows.length}</span>
        <span>Total: <b className="text-ink tabular-nums">{formatMoney(total, cur)}</b></span>
      </div>

      <PhoneList empty={filtered.length === 0 && <div className="p-6 text-center text-sm text-muted">No expenses match your filters.</div>}>
        {filtered.map((r) => (
          <PhoneRow
            key={r.id}
            href={`/expenses/${r.id}/edit`}
            initial={r.payee || r.category || "?"}
            tint="warn"
            title={r.payee || r.description || "—"}
            subtitle={<>{r.category && r.category !== "—" ? <>{r.category} · </> : null}{r.date}{r.payee && r.description ? <> · {r.description}</> : null}</>}
            amount={<>− {formatMoney(r.amount, r.currency)}</>}
            menu={
              <RowMenu>
                {(close) => (
                  <>
                    <Link href={`/expenses/${r.id}/edit`} className={menuItem} onClick={close}>
                      <MenuIcon d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z" /> Edit
                    </Link>
                    <MenuDelete action={deleteExpenseAction} id={r.id} close={close} confirmText="Delete this expense?" />
                  </>
                )}
              </RowMenu>
            }
          />
        ))}
      </PhoneList>

      <div className="card hidden overflow-x-auto md:block">
        <table className="w-full min-w-[680px]">
          <thead className="border-b border-line">
            <tr>
              <th className="th">Date</th>
              <th className="th">Paid to</th>
              <th className="th">Category</th>
              <th className="th">Description</th>
              <th className="th text-right">Amount</th>
              <th className="th w-20 text-right"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {filtered.map((r) => (
              <tr key={r.id} className="hover:bg-canvas">
                <td className="td whitespace-nowrap text-muted">{r.date}</td>
                <td className="td">{r.payee || "—"}</td>
                <td className="td">
                  {r.category && r.category !== "—" ? (
                    <span className="badge bg-slate-100 text-slate-600">{r.category}</span>
                  ) : "—"}
                </td>
                <td className="td">{r.description}</td>
                <td className="td text-right font-medium tabular-nums">{formatMoney(r.amount, r.currency)}</td>
                <td className="td">
                  <div className="flex items-center justify-end gap-1">
                    <Link href={`/expenses/${r.id}/edit`} className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-canvas hover:text-ink">Edit</Link>
                    <form action={deleteExpenseAction} onSubmit={(e) => { if (!confirm("Delete this expense?")) e.preventDefault(); }}>
                      <input type="hidden" name="id" value={r.id} />
                      <SubmitButton className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-red-50 hover:text-red-600" pendingText="Deleting…">Delete</SubmitButton>
                    </form>
                  </div>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr><td className="td text-muted" colSpan={6}>No expenses match your search.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
