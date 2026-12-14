// The hover hints every `.tip[data-tip]` control carries, drawn by one layer on the page body rather than
// as each control's own ::before, so a scrolling panel doesn't cut them off, and none lies over the label
// beside it. Above the control where there's room, below it where there isn't (the toolbar, the top card),
// always inside the window, wrapping when long. Fades in after a moment's hover (a pointer passing over
// sets nothing flickering), at once when another hint was just showing; keyboard focus shows it too.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const DELAY = 250;
const HANDOFF_MS = 360;
const GAP = 8;
const EDGE = 8;

/** A hint that would only repeat what's already open (the table talk under its button). */
const muted = (el: Element) => el.matches('.chat-btn.on');

/**
 * The bubble as wide as its longest line: a hint that wraps is balanced over its lines, and its box
 * would otherwise keep the full width it was allowed, the lines sitting at its left with a gap beside them.
 */
function fitWidth(b: HTMLElement, text: string) {
  b.style.width = '';
  b.dataset.fit = text;
  const range = document.createRange();
  range.selectNodeContents(b);
  let left = Infinity;
  let right = -Infinity;
  for (const line of range.getClientRects()) {
    left = Math.min(left, line.left);
    right = Math.max(right, line.right);
  }
  if (!(right > left)) return;
  const cs = getComputedStyle(b);
  const sides = cs.boxSizing === 'border-box' ? b.offsetWidth - b.clientWidth + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) : 0;
  b.style.width = `${Math.ceil(right - left + sides) + 1}px`;
}

export function HintTip() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number; below: boolean; ready: boolean } | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLElement | null>(null);
  const placeRef = useRef<() => void>(() => {});

  useEffect(() => {
    let timer = 0;
    let settleRaf = 0;
    let settleUntil = 0;
    let hiddenAt = 0;
    let visible = false;

    const place = () => {
      const el = target.current;
      if (!el) return;
      if (!el.isConnected || muted(el)) return hide();
      const text = el.dataset.tip;
      if (!text) return hide();
      const b = bubble.current;
      if (!b) return;
      const r = el.getBoundingClientRect();
      if (b.dataset.fit !== text) fitWidth(b, text);
      const w = b.offsetWidth;
      const h = b.offsetHeight;
      const below = r.top - GAP - h < EDGE;
      const x = Math.min(Math.max(r.left + r.width / 2 - w / 2, EDGE), innerWidth - EDGE - w);
      const y = below ? r.bottom + GAP : r.top - GAP - h;
      setTip((t) => (t && t.ready && t.text === text && t.x === x && t.y === y && t.below === below ? t : { text, x, y, below, ready: true }));
    };
    placeRef.current = place;

    // Track briefly only while a hover transition (e.g. card stack lift) settles, then rest idle.
    const settleLoop = () => {
      settleRaf = 0;
      if (!target.current || !visible) return;
      place();
      if (performance.now() < settleUntil) settleRaf = requestAnimationFrame(settleLoop);
    };
    const trackBriefly = (ms = 280) => {
      settleUntil = Math.max(settleUntil, performance.now() + ms);
      if (!settleRaf) settleRaf = requestAnimationFrame(settleLoop);
    };

    const show = (el: HTMLElement, immediate: boolean) => {
      clearTimeout(timer);
      target.current = el;
      const go = () => {
        visible = true;
        const text = el.dataset.tip ?? '';
        if (!text) return hide();
        setTip((prev) => ({ text, x: prev?.x ?? -9999, y: prev?.y ?? -9999, below: prev?.below ?? false, ready: false }));
        trackBriefly(280);
      };
      if (immediate) go();
      else timer = window.setTimeout(go, DELAY);
    };

    function hide() {
      clearTimeout(timer);
      cancelAnimationFrame(settleRaf);
      settleRaf = 0;
      if (visible) hiddenAt = performance.now();
      visible = false;
      target.current = null;
      setTip(null);
    }

    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const el = (e.target as Element | null)?.closest?.<HTMLElement>('.tip[data-tip]');
      if (!el || el === target.current || muted(el)) return;
      // Instant handoff when moving swiftly from one hinted control to its neighbour.
      const quick = visible || performance.now() - hiddenAt < HANDOFF_MS;
      show(el, quick);
    };
    const out = (e: PointerEvent) => {
      const el = target.current;
      if (el && !(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) hide();
    };
    const focus = (e: FocusEvent) => {
      const el = (e.target as Element | null)?.closest?.<HTMLElement>('.tip[data-tip]');
      if (el && el.matches(':focus-visible') && !muted(el)) show(el, false);
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && hide();
    const sync = () => visible && place();
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', hide);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    window.addEventListener('blur', hide);
    return () => {
      hide();
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  // Measure and place synchronously before first paint so `tip-in` starts at real coordinates.
  useLayoutEffect(() => {
    if (tip && !tip.ready) placeRef.current();
  }, [tip]);

  if (!tip) return null;
  // (Decorative: every hinted control already says the same in its accessible name or label.)
  return createPortal(
    <div ref={bubble} className={`hint-tip${tip.below ? ' below' : ''}`} style={{ left: tip.x, top: tip.y, visibility: tip.ready ? undefined : 'hidden' }} aria-hidden>
      {tip.text}
    </div>,
    document.body,
  );
}
