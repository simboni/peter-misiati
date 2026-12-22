import Link from "next/link";
import type { ReactNode } from "react";

export type Tint = "brand" | "good" | "warn" | "bad" | "info" | "none";

/**
 * One row of a phone list: avatar · who/what · amount + status · ⋮.
 * Client-first, amount right-aligned in tabular figures, status as text+colour.
 * Rendered inside <PhoneList>, which is hidden from md up (desktop keeps tables).
 */
export function PhoneRow({
  href,
  external,
  initial,
  tint = "brand",
  title,
  subtitle,
  amount,
  badge,
  menu,
}: {
  href?: string;
  external?: boolean;
  initial: string;
  tint?: Tint;
  title: ReactNode;
  subtitle?: ReactNode;
  amount?: ReactNode;
  badge?: ReactNode;
  menu?: ReactNode;
}) {
  const body = (
    <>
      <span aria-hidden className={`tp-tint-${tint} grid h-10 w-10 flex-none place-items-center rounded-full text-sm font-bold`}>
        {initial.trim().charAt(0).toUpperCase() || "•"}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-semibold text-ink">{title}</span>
        {subtitle && <span className="block truncate text-xs text-muted">{subtitle}</span>}
      </span>
      {(amount || badge) && (
        <span className="flex flex-none flex-col items-end gap-1">
          {amount && <span className="tp-amt text-sm font-bold tabular-nums text-ink">{amount}</span>}
          {badge}
        </span>
      )}
    </>
  );
  const cls = "tp-press flex min-w-0 flex-1 items-center gap-3 py-1";
  return (
    <div className="flex items-center gap-1 py-2 pl-3 pr-1">
      {href ? (
        external ? (
          <a href={href} target="_blank" rel="noreferrer" className={cls}>{body}</a>
        ) : (
          <Link href={href} className={cls}>{body}</Link>
        )
      ) : (
        <div className={cls}>{body}</div>
      )}
      {menu ?? <span className="w-2" />}
    </div>
  );
}

export function PhoneList({ children, empty }: { children: ReactNode; empty?: ReactNode }) {
  return (
    <div className="card divide-y divide-line overflow-hidden md:hidden">
      {children}
      {empty}
    </div>
  );
}

/**
 * Horizontal status chips for phones (replaces the stacked <select> there).
 * One tap filters; the selected chip is solid brand. Pair with a select that
 * is `hidden sm:block` for desktop.
 */
export function StatusChips({
  options,
  value,
  onChange,
  label = "Filter by status",
}: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
  label?: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="tp-chips -mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5 sm:hidden">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(o.value)}
            className={`tp-press h-9 flex-none rounded-full border px-4 text-sm font-semibold capitalize ${on ? "border-brand-600 bg-brand-600 text-white" : "border-line bg-surface text-ink"}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
