// Where the HUD's glass panels are, for the frost drawn into the frame under them (see
// render/core/frost.ts), and their browser filter taken off while it is: each frame, every panel's
// box on the canvas, its corner and its opacity (one fading in is frosted as faintly); now and then,
// which panels there are and the filter's contrast and brightness (app/glassLight.ts moves them with
// the sky). Only the game's own panels over the island (the expansions' ledger, the phone's status
// line, dock and news lines among them): dialogs, menus, banners and the title keep the browser's filter, as does the flat map
// (and the change to and from it: see `handedBack`), the parchment look (no glass) and More contrast (no blur). `?cssfrost`
// leaves it all to the browser, to compare.

import { useUI } from '../game/store';
import type { World } from '../render/World';
import { FROST_MAX } from '../render/core/frost';
import { getGlassFilter, repaintGlass } from './glassLight';

const PANELS = ':is(.player-panel, .toolbar, .bank, .logpanel, .hand, .devhand, .actions, .cdock-panel, .ledger:not(.sheet)).parchment, :is(.status-bar, .cticker li, .banner-sub, .paused-pill, .al-face, .errorbar)';

/** Grace window (ms) to keep measuring panel boxes after a DOM/style mutation so CSS transitions finish cleanly. */
const SETTLE_MS = 450;

export function frostPanels(world: World) {
  const stage = world.stage;
  const frost = stage.frost;
  const backend = (stage.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;
  // Without WebGPU there is no frost in the frame, and the browser's filter would blur what is
  // behind every panel again each frame the island moves: on a phone, a cost the size of the
  // game's own drawing. So the glass is solid there, as for reduced transparency (styles/glass.css).
  if (!backend?.isWebGPUBackend) {
    document.documentElement.dataset.backdrop = 'solid';
    repaintGlass();
    // (Nothing more to do: the frame never takes the panels over here.)
    return;
  }
  if (new URLSearchParams(location.search).has('cssfrost')) return;
  const reducedTrans = matchMedia('(prefers-reduced-transparency: reduce)');
  let panels: HTMLElement[] = [];
  let layer: HTMLElement | null = null;
  let treeDirty = true;
  let layoutUntil = Infinity;
  let canvasRect = { left: 0, top: 0, width: 1, height: 1 };
  let canvasDirty = true;
  let lastCanvasW = 0;
  let lastCanvasH = 0;

  const markLayout = () => {
    layoutUntil = Math.max(layoutUntil, performance.now() + SETTLE_MS);
  };
  const markTree = () => {
    treeDirty = true;
    markLayout();
  };

  const affectsPanel = (node: Node): boolean => {
    if (node.nodeType !== 1) return false;
    const el = node as HTMLElement;
    if (el === layer) return true;
    for (let i = 0; i < panels.length; i++) if (el === panels[i] || el.contains(panels[i])) return true;
    return el.matches(PANELS) || el.querySelector(PANELS) !== null;
  };

  // Observe only .ui-layer (attached lazily once mounted) rather than all of document.body,
  // and ignore internal card/number/flight churn inside panels (ResizeObserver covers size shifts).
  const mo = new MutationObserver((records) => {
    let layout = false;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (r.type === 'childList') {
        for (let j = 0; j < r.addedNodes.length; j++) {
          if (affectsPanel(r.addedNodes[j])) {
            treeDirty = true;
            layout = true;
            break;
          }
        }
        if (!treeDirty) {
          for (let j = 0; j < r.removedNodes.length; j++) {
            if (affectsPanel(r.removedNodes[j])) {
              treeDirty = true;
              layout = true;
              break;
            }
          }
        }
      } else if (affectsPanel(r.target)) {
        if (r.attributeName === 'class') treeDirty = true;
        layout = true;
      }
    }
    if (layout) markLayout();
  });
  const attachLayer = (el: HTMLElement | null) => {
    if (el === layer) return;
    mo.disconnect();
    layer = el;
    if (layer) mo.observe(layer, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
    markTree();
  };

  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      if (e.target === stage.canvas) canvasDirty = true;
    }
    markLayout();
  });
  ro.observe(stage.canvas);
  const onResize = () => {
    canvasDirty = true;
    markLayout();
  };
  window.addEventListener('resize', onResize, { passive: true });
  window.visualViewport?.addEventListener('resize', onResize, { passive: true });

  const corners = new WeakMap<HTMLElement, number>();
  const take = (el: HTMLElement) => {
    el.style.setProperty('backdrop-filter', 'none');
    el.style.setProperty('-webkit-backdrop-filter', 'none');
    ro.observe(el);
  };
  const release = (el: HTMLElement) => {
    el.style.removeProperty('backdrop-filter');
    el.style.removeProperty('-webkit-backdrop-filter');
    ro.unobserve(el);
  };
  const off = () => {
    for (const el of panels) release(el);
    panels = [];
    frost.count.value = 0;
    frost.safeRect.value.set(0, 0, 0, 0);
    frost.setActive(false);
    treeDirty = true;
  };

  // Keep filter synced immediately in case glassLight painted before frostPanels ran.
  const initF = getGlassFilter();
  frost.setFilter(initF.contrast, initF.bright);

  const unsub = world.onFrame(() => {
    const root = document.documentElement;
    // The glass is the browser's from the moment the view starts to change, and the frame's again
    // only once the map is gone: handed over once each way, never while the map fades (panels
    // would snap from one frost to the other over a canvas that is covered).
    const ui = useUI.getState();
    const handedBack = ui.viewMode === '3d' && ui.flatPhase === null;
    const on = !!backend?.isWebGPUBackend && root.dataset.look === 'glass' && root.dataset.contrast !== 'more' && !reducedTrans.matches && ui.screen === 'game' && world.drawEnabled !== false && handedBack;
    if (!on) {
      if (panels.length || frost.count.value) off();
      return;
    }
    if (!layer || !layer.isConnected) attachLayer(document.querySelector<HTMLElement>('.ui-layer'));
    if (!layer) return;

    const now = performance.now();
    if (stage.canvas.width !== lastCanvasW || stage.canvas.height !== lastCanvasH) {
      lastCanvasW = stage.canvas.width;
      lastCanvasH = stage.canvas.height;
      canvasDirty = true;
    }
    if (!treeDirty && !canvasDirty && now > layoutUntil) return;

    if (treeDirty) {
      treeDirty = false;
      const found = [...layer.querySelectorAll<HTMLElement>(PANELS)].slice(0, FROST_MAX);
      for (const el of panels) if (!found.includes(el)) release(el);
      for (const el of found) if (!panels.includes(el)) take(el);
      panels = found;
      const f = getGlassFilter();
      frost.setFilter(f.contrast, f.bright);
    }

    // If the entire UI layer is hidden (e.g. screenshot capture or hudHeld fade), don't stamp ghost boxes.
    const layerStyle = getComputedStyle(layer);
    if (layerStyle.visibility === 'hidden' || layerStyle.display === 'none' || Number(layerStyle.opacity) <= 0.01) {
      frost.count.value = 0;
      frost.safeRect.value.set(0, 0, 0, 0);
      frost.setActive(false);
      return;
    }

    if (canvasDirty) {
      canvasDirty = false;
      const cr = stage.canvas.getBoundingClientRect();
      canvasRect = { left: cr.left, top: cr.top, width: cr.width, height: cr.height };
    }
    const kx = stage.canvas.width / Math.max(1, canvasRect.width);
    const ky = stage.canvas.height / Math.max(1, canvasRect.height);
    let n = 0;
    for (let i = 0; i < panels.length; i++) {
      const el = panels[i];
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      let shown = 1;
      for (let p: HTMLElement | null = el; p && shown > 0.01 && p !== layer; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (ps.visibility === 'hidden') {
          shown = 0;
          break;
        }
        shown *= Number(ps.opacity);
      }
      if (shown <= 0.01) continue;
      let corner = corners.get(el);
      if (corner === undefined) corners.set(el, (corner = Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0));
      // (The corner as drawn: the hand is zoomed to fit, and its box above is too, but not its CSS radius.)
      corner *= (el as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
      (frost.boxes.array[n] as import('three').Vector4).set((r.left - canvasRect.left) * kx, (r.top - canvasRect.top) * ky, (r.right - canvasRect.left) * kx, (r.bottom - canvasRect.top) * ky);
      // (A corner wider than half the box is cut to it, as the browser's is: the news lines are pills.)
      (frost.looks.array[n] as import('three').Vector4).set(Math.min(corner, r.width / 2, r.height / 2) * kx, shown, 0, 0);
      n++;
    }
    const cw = stage.canvas.width, ch = stage.canvas.height;
    let sL = 0, sT = 0, sR = cw, sB = ch;
    for (let i = 0; i < n; i++) {
      const b = frost.boxes.array[i] as import('three').Vector4;
      // Push whichever edge of the central HUD-free inset rectangle requires the smallest cut so
      // the majority of the island viewport skips the 20-box SDF loop completely.
      const pad = 2;
      const cutL = b.z + pad - sL, cutR = sR - (b.x - pad), cutT = b.w + pad - sT, cutB = sB - (b.y - pad);
      if (cutL <= 0 || cutR <= 0 || cutT <= 0 || cutB <= 0) continue;
      const m = Math.min(cutL, cutR, cutT, cutB);
      if (m === cutT) sT = b.w + pad;
      else if (m === cutB) sB = b.y - pad;
      else if (m === cutL) sL = b.z + pad;
      else sR = b.x - pad;
    }
    if (n > 0 && sR - sL > 16 && sB - sT > 16) frost.safeRect.value.set(sL, sT, sR, sB);
    else frost.safeRect.value.set(0, 0, 0, 0);
    frost.count.value = n;
    frost.setActive(n > 0);
  });

  return () => {
    unsub();
    mo.disconnect();
    ro.disconnect();
    window.removeEventListener('resize', onResize);
    window.visualViewport?.removeEventListener('resize', onResize);
    off();
  };
}
