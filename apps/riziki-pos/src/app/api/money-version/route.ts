/**
 * `GET /api/money-version` — the stamp sw.js checks a saved screen against.
 *
 * WHAT THIS REPLACES. The counter was charging old prices after the owner
 * changed them, because the worker served a saved copy of the till. The first
 * fix made the money screens WAIT for the network instead — up to twelve
 * seconds. That is correct and unusable: it spent the wait on every screen
 * load, all day, to guard against a price change that happens a few times a
 * week. The shop reported it as the screens lagging in the evenings, which is
 * when the line into town is worst, so the fix cost most exactly when it
 * could least be afforded.
 *
 * The question was never "is this copy old?" but "has anything I would charge
 * for changed since it was saved?" — and that is a few bytes, not a whole
 * rendered page. See `moneyVersion` and MUST_BE_FRESH in public/sw.js.
 */
import { moneyVersion } from "@/lib/money-version.ts";
import { currentUser } from "@/lib/auth.ts";

export const dynamic = "force-dynamic";

export async function GET() {
  // Signed-in only: the sums are the shop's figures. A 401 simply sends the
  // worker down its slower, still-correct path.
  const user = await currentUser();
  if (!user) return new Response("", { status: 401 });

  return new Response(moneyVersion(), {
    headers: { "content-type": "text/plain", "cache-control": "no-store" },
  });
}
