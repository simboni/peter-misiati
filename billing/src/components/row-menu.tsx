"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const MENU_W = 208;

/** Shared item style: 44px rows under a coarse pointer, compact on desktop. */
export const menuItem =
  "flex w-full items-center gap-2.5 px-3 py-3 text-left text-sm text-ink hover:bg-canvas sm:py-2";

/**
 * "⋮" overflow menu for a list row. The menu is portalled and positioned in
 * viewport coordinates: it opens downward, flips upward when there isn't room,
 * and keeps clear of the phone shell's title bar and bottom tab bar.
 * Every row action lives here, so nothing depends on a swipe gesture.
 */
export function RowMenu({ label = "Actions", children }: { label?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);

  const place = useCallback(() => {
    const b = btnRef.current?.getBoundingClientRect();
    if (!b) return;
    const vh = window.innerHeight;
    const margin = 8;
    const gap = 6;
    const menuH = menuRef.current?.offsetHeight || 260;
    const left = Math.max(margin, Math.min(b.right - MENU_W, window.innerWidth - MENU_W - margin));
    const native = document.documentElement.dataset.app === "native";
    const appShell = document.documentElement.dataset.shell === "app";
    const topFloor = appShell ? (native ? 26 : 0) + 56 + margin : margin;
    const bottomReserve = appShell ? 64 + margin : 0;
    const spaceBelow = vh - bottomReserve - b.bottom - margin;
    const spaceAbove = b.top - topFloor;
    const openUp = spaceBelow < menuH && spaceAbove > spaceBelow;
    let top = openUp ? b.top - menuH - gap : b.bottom + gap;
    top = Math.max(topFloor, Math.min(top, vh - bottomReserve - menuH - margin));
    setCoords({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const r = requestAnimationFrame(place);
    return () => cancelAnimationFrame(r);
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const reposition = () => place();
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, place]);

  return (
    <div className="flex justify-end">
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        className="grid h-11 w-11 place-items-center rounded-full text-muted hover:bg-canvas hover:text-ink sm:h-8 sm:w-8 sm:rounded-lg"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden>
          <circle cx="12" cy="5" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="12" cy="19" r="1.6" />
        </svg>
      </button>
      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ position: "fixed", top: coords.top, left: coords.left, width: MENU_W, maxHeight: "calc(100vh - 16px)", overflowY: "auto" }}
            className="tp-pop z-[70] overflow-hidden rounded-2xl border border-line bg-surface py-1 shadow-xl"
          >
            {children(close)}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function MenuIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 flex-none" aria-hidden>
      <path d={d} />
    </svg>
  );
}

/** Delete entry that posts to a server action after a confirm. */
export function MenuDelete({
  action,
  id,
  confirmText,
  close,
}: {
  action: (fd: FormData) => void | Promise<void>;
  id: string;
  confirmText: string;
  close: () => void;
}) {
  return (
    <>
      <div className="my-1 border-t border-line" />
      <form
        action={action}
        onSubmit={(e) => {
          if (!confirm(confirmText)) e.preventDefault();
          else close();
        }}
      >
        <input type="hidden" name="id" value={id} />
        <button type="submit" className={`${menuItem} text-red-600 hover:bg-red-50`}>
          <MenuIcon d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" /> Delete
        </button>
      </form>
    </>
  );
}
