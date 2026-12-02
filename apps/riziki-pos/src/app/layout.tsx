import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";
import { currentUser, grantedTo } from "@/lib/auth";
import { BottomNav, MenuDrawer } from "@/components/nav";
import OfflineStatus from "@/components/offline-status";
import AppHeader from "@/components/app-header";
import { moneyVersion } from "@/lib/money-version.ts";
import OfflineNotice from "@/components/offline-notice";
import RegisterSW from "@/components/register-sw";
import { signOut } from "@/app/actions/session";
import { SignOutButton } from "@/components/sign-out-button";
import { markSrc } from "@/lib/brand";

export const metadata: Metadata = {
  title: "Riziki POS",
  description: "Riziki Industrial Chemicals — mixing, stock and point of sale",

  /*
    Say where the tab icon is, rather than letting the browser guess.

    Both PNGs have been sitting in `public/` all along, and `RegisterSW` already
    points iOS and the manifest at them — but nothing ever declared a plain
    `rel="icon"`, so every page load ended in a blind guess at `/favicon.ico`
    and a 404 in the console. The apple-touch and manifest links stay where they
    are; declaring them here as well would only emit each of them twice.
  */
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  },
};

export const viewport: Viewport = {
  themeColor: "#0e7c86",
  width: "device-width",
  initialScale: 1,
};

// The shop's data changes on every sale; never serve a cached shell.
export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const logo = markSrc();
  const user = await currentUser();

  /*
    The stamp the service worker checks a saved screen against.

    One scan of about a hundred rows on a layout that is already dynamic, so
    it costs nothing worth measuring — and it is what lets the worker show a
    saved till INSTANTLY rather than waiting twelve seconds to discover that
    nothing had changed. React 19 hoists this into <head>; it is read out of
    the cached HTML by sw.js and never by the page itself. Signed-in pages
    only: the login screen is never cached and has no prices on it.
  */
  const money = user ? moneyVersion() : null;

  return (
    <html lang="en">
      {money ? <meta name="money-version" content={money} /> : null}
      <body className="min-h-dvh">
        <RegisterSW />
        {/* Nothing is reserved down the side any more: the menu is a drawer
            over the page, so every screen gets the full width. */}
        <div className="min-h-dvh">
          {user ? (
            <AppHeader
              menu={<MenuDrawer isOwner={user.role === "owner"} granted={grantedTo(user)} />}
              status={<OfflineStatus />}
              home={
                <Link
                  href="/"
                  className="flex h-full w-full items-center"
                  aria-label="Home"
                  title="Home"
                >
                  {logo ? (
                    /* A light plate behind it: the emblem's flask is drawn in
                       white with a dark outline, and on this dark green header
                       the glass would disappear into the background. */
                    <img
                      src={logo}
                      alt=""
                      aria-hidden="true"
                      className="h-full w-full rounded-xl bg-white object-contain p-1"
                    />
                  ) : (
                    <span className="flex h-full w-full items-center justify-center rounded-xl bg-white/10 text-xs font-extrabold tracking-wide text-white ring-1 ring-inset ring-white/25">
                      RZ
                    </span>
                  )}
                </Link>
              }
            >
              <div className="flex-1 leading-tight">
                <div className="text-sm font-bold">Riziki Industrial Chemicals</div>
                <div className="text-[11px] font-medium text-frost">
                  {user.name} · {user.role === "owner" ? "Owner" : "Attendant"}
                </div>
              </div>
              <SignOutButton action={signOut} />
            </AppHeader>
          ) : null}

          <main
            className={
              user
                ? "mx-auto w-full max-w-lg px-4 pb-32 pt-5 md:max-w-3xl md:px-6 md:pt-6 lg:mx-0 lg:max-w-none lg:px-5 lg:pb-[var(--pos-pad)] lg:pt-[var(--pos-pad)] xl:px-6 2xl:px-8"
                : "mx-auto w-full max-w-lg px-4 py-6"
            }
          >
            {user ? <OfflineNotice /> : null}
            {children}
          </main>

          {user ? <BottomNav isOwner={user.role === "owner"} granted={grantedTo(user)} /> : null}
        </div>
      </body>
    </html>
  );
}
