/**
 * What the counter sees while a screen is on its way.
 *
 * THE SHOP CALLED THIS "HANGING", AND IT WAS NOT ALWAYS WRONG.
 *
 * Every page in this app is `force-dynamic` — there is no static copy of any
 * of them, so nothing can be prefetched and EVERY tap waits on the server to
 * render before a single pixel changes. On a good line that is a few tens of
 * milliseconds and nobody notices. On a bad evening it is seconds of a screen
 * that looks exactly as it did before the tap: no movement, no spinner, no
 * acknowledgement that anything was pressed at all.
 *
 * So the attendant taps again. And again. Which is how a slow screen becomes
 * a double-rung sale, and it is visible in this shop's own ledger — voids
 * noted "REPEATED" and "DOUBLE ENTRY". This file is as much about those as
 * it is about patience.
 *
 * Next's own guidance is to prefer a route-level fallback over per-link
 * spinners, and this is it. The shell around it — header, menu, bottom tabs —
 * stays exactly where it is, because the layout does not re-render. Only the
 * content area is replaced, so the counter can already see where it is going
 * while it waits.
 *
 * ONE PER FOLDER, NOT ONE AT THE ROOT, AND THAT WAS LEARNED THE HARD WAY.
 * A loading.tsx at the top of app/ was expected to cover everything beneath
 * it. It does not: it answers for the root page only, and tapping Stock on a
 * deliberately slowed link showed nothing at all. The documentation says to
 * put the file "inside a folder" and means it literally. So the UI lives here
 * as a component and each screen re-exports it in one line, which is also how
 * it stays identical everywhere instead of drifting into five skeletons.
 *
 * Deliberately plain. A skeleton that mimicked each screen would be five
 * files to keep in step with five layouts, and would be wrong the first time
 * one of them changed. A bar that moves says the one thing that matters.
 */
export default function ScreenLoading() {
  return (
    <div className="py-2" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading</span>

      {/* A bar that is always moving. Not a percentage — nothing here knows
          how far along the server is, and a progress bar that lies is worse
          than one that simply says "still working". */}
      <div
        aria-hidden
        className="h-1 w-full overflow-hidden rounded-full bg-brand-soft"
      >
        <div className="h-full w-1/3 animate-[loading-sweep_1.1s_ease-in-out_infinite] rounded-full bg-brand" />
      </div>

      {/* Enough shape that the screen reads as a screen arriving rather than
          a screen that has emptied itself. */}
      <div className="mt-5 space-y-3" aria-hidden>
        <div className="h-7 w-2/5 animate-pulse rounded-lg bg-wash" />
        <div className="h-24 w-full animate-pulse rounded-2xl bg-wash" />
        <div className="h-24 w-full animate-pulse rounded-2xl bg-wash" />
        <div className="h-24 w-full animate-pulse rounded-2xl bg-wash" />
      </div>
    </div>
  );
}
