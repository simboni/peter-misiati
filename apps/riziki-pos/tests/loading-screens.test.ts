/**
 * Every screen the counter reaches must say something when it is tapped.
 *
 * Pure filesystem checks — no database, no Next — because what is being held
 * here is a convention, and a convention is only worth having if adding the
 * next screen cannot quietly skip it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const app = new URL("../src/app/", import.meta.url).pathname;

/*
  THE SCREENS A BUSY COUNTER ACTUALLY OPENS.

  Not every route: a PDF, a print view and an export have no counter waiting
  on them. These are the ones somebody taps with a customer standing there,
  and the ones where no feedback turns into a second tap — which is how a
  sale gets rung twice, and this shop's ledger carries voids noted "REPEATED"
  and "DOUBLE ENTRY" to prove it.
*/
const COUNTER_SCREENS = [
  "",
  "sell",
  "stock",
  "items",
  "sales",
  "customers",
  "check",
  "formulas",
  "more",
  "reports",
  "wholesale",
  "purchases",
  "mix",
  "day-close",
  "expenses",
];

for (const screen of COUNTER_SCREENS) {
  test(`${screen || "the dashboard"} tells the counter it is loading`, () => {
    const dir = join(app, screen);
    assert.ok(existsSync(join(dir, "page.tsx")), `${screen || "/"} still exists`);
    assert.ok(
      existsSync(join(dir, "loading.tsx")),
      `${screen || "/"} has no loading.tsx — a tap on a slow link would show nothing`,
    );
  });
}

test("they all show the same waiting screen, rather than five of their own", () => {
  /*
    A loading.tsx at the ROOT of app/ was expected to cover everything under
    it. It does not — it answers for the root page only, and tapping Stock on
    a deliberately slowed link showed nothing at all. The file has to be in
    each folder, which is a standing invitation for five skeletons to drift
    apart, so each one is a single re-export of the same component.
  */
  for (const screen of COUNTER_SCREENS) {
    const body = readFileSync(join(app, screen, "loading.tsx"), "utf8");
    assert.match(
      body,
      /export \{ default \} from "@\/components\/screen-loading"/,
      `${screen || "/"} should re-export the shared one, not define its own`,
    );
  }
});

test("the waiting screen says it is busy in a way a screen reader can hear", () => {
  const body = readFileSync(new URL("../src/components/screen-loading.tsx", import.meta.url), "utf8");
  assert.match(body, /aria-busy="true"/);
  assert.match(body, /aria-live=/);
  assert.match(body, /sr-only/, "and in words, not only as a moving bar");
});
