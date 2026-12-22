"use client";

import { useEffect, useState } from "react";

/**
 * The one celebration in the app: shown only when a payment has just settled
 * an invoice in full. A "PAID" stamp, a short haptic tick and a sub-second
 * confetti burst. Reduced-motion users get the stamp without movement.
 * Never used for anything that isn't real money arriving.
 */
export function PaidCelebration({ amountText }: { amountText: string }) {
  const [show, setShow] = useState(true);
  useEffect(() => {
    try {
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) navigator.vibrate?.(15);
    } catch {
      /* ignore */
    }
    const t = setTimeout(() => setShow(false), 2200);
    return () => clearTimeout(t);
  }, []);
  if (!show) return null;
  const bits = Array.from({ length: 18 }, (_, i) => i);
  return (
    <div className="tp-celebrate no-print" role="status" aria-live="polite" onClick={() => setShow(false)}>
      <div className="tp-confetti" aria-hidden>
        {bits.map((i) => (
          <i key={i} style={{ ["--i" as string]: i } as React.CSSProperties} />
        ))}
      </div>
      <div className="tp-stamp">
        <span className="tp-stamp-word">PAID</span>
        <span className="tp-stamp-amt">{amountText}</span>
      </div>
    </div>
  );
}
