# TallyPay on phones: the flagship pass (Dec 2026)

Most TallyPay users open it on a phone, in a browser or the Android app. Until
now the app-style shell (green title bar, bottom tabs, raised **+**) existed
only inside the Android app. Phone browsers got the desktop layout squeezed
down: a hamburger, three theme buttons in the header, stacked dropdown filters,
tables and 28px text links. This pass makes every phone get the app.

## What the research said

These are the conventions behind current top finance apps (M-Pesa, Revolut,
Monzo, Wave, Stripe Dashboard, Zoho Invoice, FreshBooks), Material 3 and
Apple's HIG, and recent fintech UX write-ups:

- **One number first.** The home screen opens on the money that matters ("owed
  to you"), in big tabular figures, with an eye toggle to hide amounts in
  public. Hiding amounts is a strong M-Pesa habit.
- **Bottom navigation with at most five destinations**, the primary action in
  the middle. Never more tabs, never a hamburger as the main way around.
- **Lists are client-first.** The avatar and who is on the left; the amount is
  right-aligned with its status underneath. Status is always **text plus
  colour**, never colour alone.
- **Filters are chips**, one tap and sideways-scrolling, not dropdowns.
- **Every row action is in a "⋮" menu.** Swipe gestures are optional extras,
  never the only route.
- **A detail screen answers "what next?"** One primary action that depends on
  the status (send a draft, record payment on an open invoice, share the
  receipt when paid), docked where the thumb is.
- **A timeline beats a table of facts.** It reads Created → Sent → each payment
  (with its M-Pesa code) → Paid.
- **Solid surfaces, no glass on Android.** Blur over scrolling lists costs
  frames on mid-range phones and hurts contrast.
- **Motion is short and purposeful**: about 150 ms taps and about 160 ms menus.
  There is **one** celebration, only for real money arriving: a "PAID" stamp, a
  15 ms haptic tick and a burst of confetti under a second. All of it is
  switched off under `prefers-reduced-motion`.
- **48px targets, 4.5:1 contrast, dark themes with near-black surfaces.**

## What changed

| Area | Before | Now |
|---|---|---|
| Shell | App chrome only in the Android app | Every phone (≤760px wide, or a short landscape touch screen) gets the app shell. `data-shell="app"` is set before first paint, so there is no flash. |
| Header | Theme buttons and a hamburger | Title bar with an eye (hide amounts), search, bell and avatar |
| Dashboard | Banner, stat chips, 8-tile grid, accordion | Hero carousel; 4 quick actions; **Needs attention** (top 3 unpaid, overdue first); **Cash flow** (6 months invoiced vs collected, server-drawn SVG with no chart library); Recent invoices |
| Invoices | 3 dropdowns, stacked cards | Status chips (All · Unpaid · Overdue · Part-paid · Draft · Paid), one grouped list, ⋮ menu |
| Quotations, receipts, expenses, credit notes, delivery notes | Cards with tiny text links | The same grouped row pattern (`PhoneRow`), chips where there is a filter, ⋮ menu with Delete inside |
| Clients | Cards with Statement / Edit / Delete text links | What each client **owes**, plus one-tap **Call** and **WhatsApp** (44px) |
| Items | A cramped table | A list with price, unit and VAT |
| Invoice detail | Desktop toolbar, a 520px table forcing the page sideways | Balance hero with a progress bar and "N days overdue"; line items as rows; **Timeline**; a status-aware action dock above the tab bar; the PAID celebration after a payment settles the invoice |

Desktop keeps its tables and sidebar. The only desktop changes are on the
dashboard (Needs attention and Cash flow side by side) and the new Timeline
card on invoices.

## Building blocks

- `components/phone-list.tsx`: `PhoneList`, `PhoneRow`, `StatusChips`.
- `components/row-menu.tsx`: `RowMenu` (portalled, flips up near the bottom,
  avoids the title bar and tab bar), `MenuDelete`, `menuItem`.
  `InvoiceRowActions` now uses it.
- `components/paid-celebration.tsx`: the only celebration.
- `globals.css`:
  - `.tp-tint-*` and `.tp-text-*` status colours that follow `data-theme`
    (the app's dark mode is a data attribute, so Tailwind `dark:` would follow
    the OS instead);
  - `.tp-amt`, which `html.tp-hide-amounts` masks as ••••;
  - `.tp-dock` and `.tp-actions` for the invoice action areas;
  - the motion keyframes.
- `server/dashboard.ts`: adds `attention` and `flow`. Both use
  `MONEY_INVOICE_SQL`, the same rule as every other figure, so drafts and voids
  never count as money.

No schema change and no migration. All money is still integer minor units from
the ledger. The progress bar's percentage is display-only.

## Not done (next)

- A real "Request M-Pesa" (STK push) button for the vendor. Today, payment
  requests go out as the share link.
- Swipe-to-act on rows. The ⋮ menu covers every action already.
- `viewTransition` page transitions. They are still experimental in Next 16.
