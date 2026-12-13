/**
 * Gesture state machine: raw pointer events in, abstract chart actions out.
 * Pure (no DOM, no timers: the host calls `onTimer` for long-press), so it is unit-testable
 * and ports directly to a Flutter GestureDetector/Listener.
 *
 *  mouse   drag = pan · wheel = zoom · ctrl+wheel / trackpad pinch = zoom · hover = crosshair
 *          shift+drag or right-drag = measure · double-click = back to live
 *  touch   drag = pan · pinch = zoom · tap = pin/unpin crosshair · drag while pinned = move crosshair
 *          long-press then drag = measure (also while the crosshair is pinned) · double-tap = back to live
 */
export type PointerKind = 'mouse' | 'touch' | 'pen';

export interface PEvent {
  type: 'down' | 'move' | 'up' | 'cancel' | 'leave';
  id: number;
  x: number;
  y: number;
  t: number;
  kind: PointerKind;
  button?: number;
  shift?: boolean;
}

export type Action =
  | { type: 'pan'; dx: number }
  | { type: 'zoom'; x: number; factor: number }
  | { type: 'crosshair'; x: number; y: number }
  | { type: 'crosshairOff' }
  | { type: 'measureStart'; x: number; y: number }
  | { type: 'measureMove'; x: number; y: number }
  | { type: 'measureEnd' }
  | { type: 'jumpLive' };

type Mode = 'idle' | 'pending' | 'pan' | 'pinch' | 'measure' | 'crosshairDrag';

export interface GestureState {
  mode: Mode;
  pointers: Map<number, { x: number; y: number; kind: PointerKind }>;
  pinned: boolean;
  moved: boolean;
  longPressAt: number | null;
  lastTapT: number;
  lastX: number;
  startX: number;
  startY: number;
  pinchDist: number;
  pinchMidX: number;
}

export const LONG_PRESS_MS = 450;
export const SLOP_PX = 8;
export const DOUBLE_TAP_MS = 300;

export const createGesture = (): GestureState => ({
  mode: 'idle', pointers: new Map(), pinned: false, moved: false, longPressAt: null,
  lastTapT: -Infinity, lastX: 0, startX: 0, startY: 0, pinchDist: 0, pinchMidX: 0,
});

function pinchGeom(s: GestureState): { dist: number; midX: number } {
  const [a, b] = [...s.pointers.values()];
  return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, midX: (a.x + b.x) / 2 };
}

export function onPointer(s: GestureState, e: PEvent): Action[] {
  switch (e.type) {
    case 'down': {
      s.pointers.set(e.id, { x: e.x, y: e.y, kind: e.kind });
      if (s.pointers.size === 2) {
        const out: Action[] = s.mode === 'measure' ? [{ type: 'measureEnd' }] : [];
        s.mode = 'pinch';
        s.longPressAt = null;
        const g = pinchGeom(s);
        s.pinchDist = g.dist; s.pinchMidX = g.midX;
        return out;
      }
      if (s.pointers.size > 2) return [];
      s.moved = false;
      s.startX = e.x; s.startY = e.y; s.lastX = e.x;
      if (e.kind === 'mouse') {
        if (e.button === 2 || e.shift) { s.mode = 'measure'; return [{ type: 'measureStart', x: e.x, y: e.y }]; }
        s.mode = 'pending';
        return [];
      }
      if (s.pinned) { s.mode = 'crosshairDrag'; s.longPressAt = e.t + LONG_PRESS_MS; return []; }
      s.mode = 'pending';
      s.longPressAt = e.t + LONG_PRESS_MS;
      return [];
    }
    case 'move': {
      const p = s.pointers.get(e.id);
      if (!p) return e.kind === 'mouse' && !s.pinned ? [{ type: 'crosshair', x: e.x, y: e.y }] : [];
      p.x = e.x; p.y = e.y;
      const hover: Action[] = e.kind === 'mouse' ? [{ type: 'crosshair', x: e.x, y: e.y }] : [];
      switch (s.mode) {
        case 'pinch': {
          if (s.pointers.size < 2) return [];
          const g = pinchGeom(s);
          const out: Action[] = [
            { type: 'pan', dx: g.midX - s.pinchMidX },
            { type: 'zoom', x: g.midX, factor: s.pinchDist / g.dist },
          ];
          s.pinchDist = g.dist; s.pinchMidX = g.midX;
          return out;
        }
        case 'pending': {
          if (Math.hypot(e.x - s.startX, e.y - s.startY) < SLOP_PX) return hover;
          s.mode = 'pan'; s.moved = true; s.longPressAt = null;
          const dx = e.x - s.lastX; s.lastX = e.x;
          return [...hover, { type: 'pan', dx }];
        }
        case 'pan': {
          const dx = e.x - s.lastX; s.lastX = e.x;
          return [...hover, { type: 'pan', dx }];
        }
        case 'measure':
          return [{ type: 'measureMove', x: e.x, y: e.y }];
        case 'crosshairDrag':
          if (Math.hypot(e.x - s.startX, e.y - s.startY) >= SLOP_PX) { s.moved = true; s.longPressAt = null; }
          return [{ type: 'crosshair', x: e.x, y: e.y }];
        default:
          return hover;
      }
    }
    case 'up':
    case 'cancel': {
      s.pointers.delete(e.id);
      const mode = s.mode;
      if (mode === 'pinch') { if (s.pointers.size === 0) s.mode = 'idle'; return []; }
      s.mode = 'idle';
      s.longPressAt = null;
      if (e.type === 'cancel') return mode === 'measure' ? [{ type: 'measureEnd' }] : [];
      if (mode === 'measure') return [{ type: 'measureEnd' }];
      if (mode === 'crosshairDrag') {
        if (!s.moved) { s.pinned = false; return [{ type: 'crosshairOff' }]; }
        return [];
      }
      if (mode === 'pending' && e.kind !== 'mouse') {
        // tap
        if (e.t - s.lastTapT < DOUBLE_TAP_MS) {
          s.lastTapT = -Infinity; s.pinned = false;
          return [{ type: 'crosshairOff' }, { type: 'jumpLive' }];
        }
        s.lastTapT = e.t;
        s.pinned = true;
        return [{ type: 'crosshair', x: e.x, y: e.y }];
      }
      return [];
    }
    case 'leave':
      return e.kind === 'mouse' && s.pointers.size === 0 && !s.pinned ? [{ type: 'crosshairOff' }] : [];
  }
}

/** Host calls this when the long-press deadline passes. */
export function onTimer(s: GestureState, now: number): Action[] {
  if ((s.mode !== 'pending' && s.mode !== 'crosshairDrag') || s.longPressAt === null || now < s.longPressAt) return [];
  s.mode = 'measure';
  s.pinned = false;
  s.longPressAt = null;
  const p = [...s.pointers.values()][0];
  return p ? [{ type: 'crosshairOff' }, { type: 'measureStart', x: p.x, y: p.y }] : [];
}

/** Wheel: deltas already normalised to pixels by the host. */
export function onWheel(dx: number, dy: number, ctrlKey: boolean, x: number): Action[] {
  if (ctrlKey) return [{ type: 'zoom', x, factor: Math.min(2, Math.max(0.5, Math.exp(dy * 0.01))) }]; // trackpad pinch; one event can't jump 7x
  if (Math.abs(dx) > Math.abs(dy)) return [{ type: 'pan', dx: -dx }];
  return [{ type: 'zoom', x, factor: Math.exp(dy * 0.0015) }];
}
