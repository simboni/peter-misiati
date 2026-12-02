/**
 * Riziki POS service worker.
 *
 * Its whole job is that no screen goes blank — or hangs. It is deliberately
 * small and hand-written: a build-time SW plugin would need a webpack config,
 * and Turbopack is the bundler here.
 *
 * The rules, and why:
 *
 *  - **GET only.** Every mutation in this app is a POST — server actions post to
 *    the page URL, and the outbox posts to /api/sync. A service worker that
 *    touched those could replay money. So anything that is not a GET falls
 *    straight through to the network, untouched and uncached.
 *
 *  - **Network first, but on a timer.** Stock and prices change with every sale,
 *    so a cached page is a last resort, never a preference. But "the network
 *    failed" and "the network will answer in ninety seconds" feel identical at a
 *    counter with a queue, and a bare `fetch()` waits for the operating system's
 *    timeout before it rejects. So the network gets a couple of seconds; if a
 *    saved copy exists and the network has not answered by then, the saved copy
 *    is served and a fresh one is fetched behind it. This is the whole
 *    difference between "sluggish" and instant on a flaky line.
 *
 *  - **Every main screen is warmed while the phone is online**, so Batch, Stock,
 *    Debts and the rest open offline even if nobody happened to visit them
 *    before the network died. Only visited pages used to be saved, which is why
 *    the counter worked offline and everything else did not.
 *
 *  - **Cache keys drop the query string** for pages, and Next's RSC payloads get
 *    their own key. A client-side navigation asks for `/batch?_rsc=<hash>`, and
 *    that hash changes with every build — matching on the whole URL filled the
 *    cache with payloads nothing would ever ask for again.
 *
 *  - The sync endpoint, the CSV export, the backup and the login page are never
 *    cached. The outbox must always reach the real till; the export and backup
 *    are the owner's live data; the login page must reflect the real session.
 *
 *  - **Cache-first for /_next/static.** Those URLs contain a build hash, so a
 *    cached copy can never be the wrong one, and it is what makes the app shell
 *    paint instantly on a dead connection.
 */

/*
 * Bumped when a saved page must not survive the update.
 *
 * `activate` deletes every cache whose name does not carry the current
 * version, so changing this empties the shop's devices of pages saved by the
 * old worker. v3 goes with widening MUST_BE_FRESH: without the bump the new
 * rules would be in force but the copies of Products & prices and Recipes
 * saved BEFORE the fix would still be sitting on the counter's phone, ready
 * to be served the next time the line drops — and this is the third time the
 * shop has reported these figures not moving. The cost is that the offline
 * pages re-warm on the next few loads, which is a minute of being online.
 */
const VERSION = "riziki-v3";
const SHELL_CACHE = `shell-${VERSION}`;
const ASSET_CACHE = `assets-${VERSION}`;

/** Enough to install to the home screen and paint something on a cold start. */
const PRECACHE = ["/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];

const NEVER_CACHE = ["/api/", "/export", "/backup", "/login"];

/**
 * The screens worth having on a dead connection. Warmed after each load while
 * online; whatever the signed-in person may not open (an attendant asking for
 * /batch) redirects, and the guard below refuses to store a redirect.
 */
const WARM_ROUTES = [
  "/",
  "/sell",
  "/stock",
  "/customers",
  "/more",
  "/sales",
  "/day-close",
  "/expenses",
  "/batch",
  "/purchases",
  // The page, not the document inside it. The handbook is ~3 MB, and warming
  // that into every phone in the background would spend the shop's data on
  // something most of them open rarely. Opening it once saves it; after that it
  // is there on a dead line, which is when a stuck attendant most needs it.
  "/handbook",
];

/** How long the network gets when we already hold a usable copy. */
const SLOW_NETWORK_MS = 2500;

/**
 * Screens where a stale copy is worse than a slow one.
 *
 * Everywhere else, the trade in `networkFirst` is right: a cached screen after
 * 2.5 seconds beats a spinner, and the figures on it are a few minutes old at
 * worst. The till is not like that. What it shows is not information, it is
 * the price the customer is charged — and a cached till goes on charging the
 * old price after the owner has changed it, with nothing on the screen to say
 * so. That was reported as "the prices don't change at the counter", and it
 * reproduces exactly: raise a price, reload the till on a slow link, and the
 * old one is still there.
 *
 * So these wait for the real answer while the browser believes it is online.
 * They still fall back to the cache when the request genuinely fails or the
 * connection is gone — a till that will not open is worse than a till showing
 * yesterday's prices, and that is the case the offline mode exists for.
 *
 * THE LIST WAS ONCE JUST THE TILL, AND THAT WAS HALF A FIX.
 *
 * The report was "the prices don't change at the counter", so the counter is
 * what got fixed. But the owner does not only read prices at the counter — he
 * changes them on Products & prices and then opens Recipes to see the effect,
 * and both of those screens were still allowed to answer from a copy saved
 * before the change. The same fault, on the screens where somebody is
 * deliberately watching for a number to move, which is the worst possible
 * place for it: the figure he is checking is the figure being served stale.
 * It came back twice more as "they are still not changing" before the cache
 * was suspected rather than the arithmetic.
 *
 * The rule is now the whole class, not the one screen that was reported:
 * anywhere a price or a cost is set, or read in order to act on it, waits for
 * the real answer. Screens that are merely useful to consult — stock levels,
 * customers, past sales — keep the fast cached copy, because being a few
 * minutes old there costs nothing and having them offline is the point.
 */
const MUST_BE_FRESH = [
  "/sell", // the till: what the customer is charged
  "/items", // Products & prices: where a price is changed in the first place
  "/formulas", // Recipes: ingredient costs and the sizes they sell in
  "/mix", // the mixing board: values a batch at today's costs, into the ledger
  "/prices", // price history: the record of what moved and when
  "/landed", // landed cost: what a delivery really cost once carriage is in
  "/check", // worth checking: every finding on it is a figure
];
/** And when we hold nothing, so waiting is the only option worth taking. */
const NO_FALLBACK_MS = 12000;

/**
 * How long to spend ASKING whether the saved copy is still right.
 *
 * WAITING WAS THE WRONG INSTRUMENT, AND THIS IS WHAT REPLACES IT.
 *
 * Making the money screens wait for the network was correct and unusable: it
 * spent up to twelve seconds on every single screen load, all day, to guard
 * against a price change that happens a few times a week. The shop reported
 * it as the screens lagging in the evenings, which is precisely when the line
 * into town is at its worst — the fix was costing most exactly when it could
 * least be afforded.
 *
 * The question was never "is this copy old?" but "has anything I would charge
 * for changed since it was saved?", and that answer is a few bytes rather
 * than a whole rendered page. Each page carries the stamp it was built with;
 * /api/money-version returns today's. Equal means the saved screen is
 * provably right and goes up at once, with no wait at all.
 *
 * Short, because this is meant to be the fast path. If the check cannot be
 * had in this time the worker falls back to the ordinary trade rather than
 * adding its own delay to the one it was trying to avoid.
 */
const VERSION_CHECK_MS = 1200;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(ASSET_CACHE);
      // One bad icon must not stop the worker installing, so each is added
      // separately and failures are ignored.
      await Promise.all(PRECACHE.map((url) => cache.add(url).catch(() => {})));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  // Lets a new build take over without the staff having to close the app.
  if (data.type === "SKIP_WAITING") self.skipWaiting();
  // Sent by the app shortly after each load, while online.
  if (data.type === "WARM") event.waitUntil(warmRoutes());
  /*
    Sent when somebody signs out. Throws away every saved page.

    The shop runs on one counter phone and two people share it. The warmed
    pages are whatever the person who was signed in could see — the home
    screen carries the shelf at cost and the day's gross profit, /sales now
    prints what each line cost, /stock is valued at cost. Clearing the cookie
    ended the session but left all of that sitting in Cache Storage, and the
    next person to sign in and go offline would have been served it. Offline
    is not an edge case here; it is the feature the counter depends on.

    Everything goes, not just the owner's pages: the service worker cannot
    see who was signed in, and a cache keyed by nobody is a cache that must
    be emptied wholesale.
  */
  if (data.type === "PURGE") {
    event.waitUntil(
      caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))),
    );
  }
});

function isNeverCached(pathname) {
  return NEVER_CACHE.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

/** True for the payload Next's client router fetches on a soft navigation. */
function isRscRequest(request, url) {
  return request.headers.get("RSC") === "1" || url.searchParams.has("_rsc");
}

/**
 * A stable cache key.
 *
 * Pages are stored per path with the query dropped, so `/stock?q=salt` serves
 * the copy warmed as `/stock`. RSC payloads get their own key so an HTML
 * document can never be handed to the client router, or the reverse.
 */
function cacheKey(request, url) {
  if (isRscRequest(request, url)) return `${url.origin}${url.pathname}?__rsc`;
  if (request.mode === "navigate") return `${url.origin}${url.pathname}`;
  return request.url;
}

/** Next sets Vary on RSC responses; ignoring it keeps offline matching honest. */
const MATCH_OPTS = { ignoreVary: true };

function fetchWithTimeout(request, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

/**
 * Only ever store a real answer for the page that was actually asked for.
 *
 * The test is the final path, not `response.redirected`: an expired session
 * sends every page to /login, and an attendant asking for /batch is bounced to
 * /, and storing either under the requested key would serve that wrong page
 * from the cache for as long as the phone stayed offline. Comparing paths says
 * exactly that, and says nothing about the benign redirects Next performs on
 * its own.
 */
function storable(request, response) {
  if (!response || !response.ok || response.type !== "basic") return false;
  if (!response.url) return !response.redirected;
  try {
    return new URL(response.url).pathname === new URL(request.url).pathname;
  } catch {
    return false;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;

  // A mutation is never served from, or written to, the cache.
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isNeverCached(url.pathname)) return;

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(cacheFirst(request));
    return;
  }

  event.respondWith(networkFirst(request, url));
});

/** Hashed build assets: immutable, so the cached copy is always the right one. */
async function cacheFirst(request) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;

  const response = await fetch(request);
  if (response && response.ok && response.type === "basic") {
    cache.put(request, response.clone());
  }
  return response;
}

/**
 * Pages, RSC payloads and images.
 *
 * The pages are `force-dynamic` and answer `no-store`, which is right for a
 * browser and wrong for this shop: on a dead connection the choice is not
 * between fresh and stale, it is between stale and a blank screen with a queue
 * waiting. So the shell is kept anyway — and every screen that shows stock says
 * what time that stock was true as of.
 */
async function networkFirst(request, url) {
  const cache = await caches.open(SHELL_CACHE);
  const key = cacheKey(request, url);
  const cached = await cache.match(key, MATCH_OPTS);

  // The browser already knows there is no network. Going to the wire anyway is
  // how a navigation used to take a minute to reach the same answer.
  if (!self.navigator.onLine && cached) return cached;

  /*
    How long to wait before giving up and serving the saved copy.

    A cached screen normally buys the short budget: 2.5 seconds, then show
    what we have. A money screen first tries to earn the saved copy outright
    — see VERSION_CHECK_MS — and only falls back to waiting when it cannot.
  */
  const fresh = MUST_BE_FRESH.some(
    (path) => url.pathname === path || url.pathname.startsWith(`${path}/`),
  );

  let budget = cached ? SLOW_NETWORK_MS : NO_FALLBACK_MS;

  if (fresh && cached) {
    const [was, now] = await Promise.all([stampOf(cached), currentStamp()]);
    if (was && now && was === now) {
      // Nothing chargeable has moved since this was saved. It is not a stale
      // copy being tolerated — it is the current answer, and it is already
      // here. Freshen it behind the screen so the next load is warm too.
      revalidate(request, key);
      return cached;
    }
    // Known to differ: the saved copy IS wrong, so waiting is worth it. If
    // either stamp could not be read we learned nothing, and adding a long
    // wait on top of a failed check is how this went wrong the first time.
    budget = was && now ? NO_FALLBACK_MS : SLOW_NETWORK_MS;
  }

  try {
    const response = await fetchWithTimeout(request, budget);
    if (storable(request, response)) cache.put(key, response.clone());
    return response;
  } catch {
    if (cached) {
      // Serve the saved copy now; try again behind it so the next tap is fresh.
      // The screen's own "as of" stamp tells the counter what it is looking at.
      revalidate(request, key);
      return cached;
    }

    // A client-side navigation asks for an RSC payload; if that is missing too,
    // a hard navigation to a cached page is still better than nothing.
    if (request.mode === "navigate") {
      const shell =
        (await cache.match(`${url.origin}/sell`, MATCH_OPTS)) ||
        (await cache.match(`${url.origin}/`, MATCH_OPTS));
      if (shell) return shell;
      return new Response(OFFLINE_PAGE, {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    throw new Error("offline and nothing saved for this request");
  }
}

/** Best-effort refresh of a copy just served stale. Never throws. */
/** The money stamp a saved page was built with, or null if it has none. */
async function stampOf(cached) {
  try {
    const text = await cached.clone().text();
    const m = text.match(/name="money-version"\s+content="([^"]*)"/);
    return m && m[1] ? m[1] : null;
  } catch {
    return null;
  }
}

/** Today's stamp, in a few bytes. Null on anything at all going wrong. */
async function currentStamp() {
  try {
    const r = await fetchWithTimeout(
      new Request("/api/money-version", { credentials: "same-origin" }),
      VERSION_CHECK_MS,
    );
    if (!r || !r.ok) return null;
    const text = (await r.text()).trim();
    return text || null;
  } catch {
    return null;
  }
}

function revalidate(request, key) {
  fetch(request)
    .then(async (response) => {
      if (!storable(request, response)) return;
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(key, response);
    })
    .catch(() => {});
}

/**
 * Save every main screen while the connection is good.
 *
 * Sequential on purpose: ten parallel page renders on one small server, fired
 * from a phone that has just finished loading, is a self-inflicted stall.
 */
async function warmRoutes() {
  if (!self.navigator.onLine) return;
  const cache = await caches.open(SHELL_CACHE);

  for (const path of WARM_ROUTES) {
    try {
      const url = new URL(path, self.location.origin);
      const request = new Request(url, {
        credentials: "same-origin",
        headers: { "x-riziki-warm": "1" },
      });
      const response = await fetchWithTimeout(request, 8000);
      if (!storable(request, response)) continue;
      await cache.put(`${url.origin}${url.pathname}`, response);
    } catch {
      // A route that will not warm is simply not available offline. Keep going.
    }
  }
}

/** Shown only when the phone is offline AND nothing at all has been cached yet. */
const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Riziki POS — offline</title>
<style>
  body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#0d2b30;background:#f2f7f7;
       display:flex;min-height:100dvh;align-items:center;justify-content:center;padding:1.5rem}
  .box{max-width:22rem;text-align:center}
  .mark{width:3rem;height:3rem;margin:0 auto 1rem;border-radius:.9rem;background:#0b3a40;color:#fff;
        display:flex;align-items:center;justify-content:center;font-weight:800}
  h1{font-size:1.15rem;margin:0 0 .5rem}
  p{margin:0 0 1rem;color:#47646a;font-size:.9rem}
  a{display:inline-block;background:#0e7c86;color:#fff;text-decoration:none;
    padding:.75rem 1.25rem;border-radius:999px;font-weight:700}
</style></head>
<body><div class="box">
  <div class="mark">RZ</div>
  <h1>No connection yet</h1>
  <p>This screen has not been opened on this phone before, so there is nothing saved to show.
     Any sale you already saved is still safe and will send itself when the network is back.</p>
  <a href="/sell">Go to the counter</a>
</div></body></html>`;
