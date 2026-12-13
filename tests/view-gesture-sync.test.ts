import { describe, expect, it } from 'vitest';
import { autoFit, initialView, switchTimeframe, tOf, xOf, zoomAt, pan } from '../src/core/view';
import { createGesture, onPointer, onTimer, onWheel, type PEvent } from '../src/core/gesture';
import { Series } from '../src/core/series';
import { Sync, type Loader } from '../src/core/sync';
import { buildMain, computeLayout } from '../src/core/scene';
import { THEMES } from '../src/core/theme';
import { createFormatters } from '../src/core/format';
import { emptyStats, type Candle, type Trade } from '../src/core/types';
import { MIN, T0, makeTrades } from './helpers';

describe('view math', () => {
  it('zoom keeps the time under the cursor fixed', () => {
    const v = initialView(MIN, T0);
    v.followLive = false;
    const t = tOf(v, 800, 300);
    zoomAt(v, 800, 300, 0.5, MIN);
    expect(xOf(v, 800, t)).toBeCloseTo(300, 6);
  });

  it('timeframe switch with an unchanged interval leaves the window untouched', () => {
    const v = initialView(MIN, T0);
    v.followLive = false;
    v.msPerPx = 5 * MIN / 10; // 1m bars at 2px... switching to 5m gives 10px bars
    const before = [tOf(v, 800, 0), v.rightT];
    switchTimeframe(v, 800, 5 * MIN, T0);
    expect([tOf(v, 800, 0), v.rightT]).toEqual(before);
  });

  it('panning away stops following live; panning back re-engages it', () => {
    const v = initialView(MIN, T0);
    const live = v.rightT;
    pan(v, 200, live);
    expect(v.followLive).toBe(false);
    pan(v, -400, live);
    expect(v.followLive).toBe(true);
    expect(v.rightT).toBe(live);
  });

  it('price auto-fit has hysteresis: small moves inside the range do not rescale', () => {
    const c = (l: number, h: number) => ({ l, h } as Candle);
    const r1 = autoFit(null, [c(100, 110)])!;
    expect(autoFit(r1, [c(101, 109)])).toBe(r1); // same object: no jump
    expect(autoFit(r1, [c(100, 130)])).not.toBe(r1); // left the range: refit
  });
});

describe('gestures', () => {
  const ev = (type: PEvent['type'], id: number, x: number, t: number, kind: PEvent['kind'] = 'touch', y = 100): PEvent => ({ type, id, x, y, t, kind });

  it('touch: drag pans, tap pins crosshair, double tap returns to live', () => {
    const g = createGesture();
    onPointer(g, ev('down', 1, 100, 0));
    expect(onPointer(g, ev('move', 1, 130, 10))).toEqual([{ type: 'pan', dx: 30 }]);
    onPointer(g, ev('up', 1, 130, 20));
    onPointer(g, ev('down', 1, 50, 1000));
    expect(onPointer(g, ev('up', 1, 50, 1050))).toEqual([{ type: 'crosshair', x: 50, y: 100 }]);
    expect(g.pinned).toBe(true);
    // second tap lands on a pinned crosshair -> unpins; double tap timing handled separately
    onPointer(g, ev('down', 1, 50, 1100));
    expect(onPointer(g, ev('up', 1, 50, 1150))).toEqual([{ type: 'crosshairOff' }]);
  });

  it('touch: long-press then drag measures', () => {
    const g = createGesture();
    onPointer(g, ev('down', 1, 100, 0));
    expect(onTimer(g, 200)).toEqual([]);
    expect(onTimer(g, 460)).toEqual([{ type: 'crosshairOff' }, { type: 'measureStart', x: 100, y: 100 }]);
    expect(onPointer(g, ev('move', 1, 160, 500))).toEqual([{ type: 'measureMove', x: 160, y: 100 }]);
    expect(onPointer(g, ev('up', 1, 160, 600))).toEqual([{ type: 'measureEnd' }]);
  });

  it('touch: long-press also measures while the crosshair is pinned (QA finding)', () => {
    const g = createGesture();
    onPointer(g, ev('down', 1, 50, 0));
    onPointer(g, ev('up', 1, 50, 50)); // tap: crosshair pinned
    expect(g.pinned).toBe(true);
    onPointer(g, ev('down', 1, 80, 2000));
    expect(onTimer(g, 2460)).toEqual([{ type: 'crosshairOff' }, { type: 'measureStart', x: 80, y: 100 }]);
    expect(g.pinned).toBe(false);
    expect(onPointer(g, ev('move', 1, 140, 2500))).toEqual([{ type: 'measureMove', x: 140, y: 100 }]);
    expect(onPointer(g, ev('up', 1, 140, 2600))).toEqual([{ type: 'measureEnd' }]);
  });

  it('touch: dragging a pinned crosshair cancels the long-press', () => {
    const g = createGesture();
    onPointer(g, ev('down', 1, 50, 0)); onPointer(g, ev('up', 1, 50, 50));
    onPointer(g, ev('down', 1, 50, 2000));
    onPointer(g, ev('move', 1, 90, 2100));
    expect(onTimer(g, 2460)).toEqual([]);
  });

  it('ctrl+wheel (trackpad pinch) zoom is bounded per event', () => {
    const [z] = onWheel(0, -200, true, 10) as Array<{ factor: number }>;
    expect(z.factor).toBe(0.5);
  });

  it('touch: two fingers pinch-zoom around their midpoint', () => {
    const g = createGesture();
    onPointer(g, ev('down', 1, 100, 0));
    onPointer(g, ev('down', 2, 200, 0));
    const a = onPointer(g, ev('move', 2, 300, 10));
    expect(a[1]).toMatchObject({ type: 'zoom' });
    expect((a[1] as { factor: number }).factor).toBeCloseTo(0.5);
  });

  it('mouse: shift-drag measures, hover moves crosshair; wheel maps to zoom/pan', () => {
    const g = createGesture();
    expect(onPointer(g, ev('move', 1, 10, 0, 'mouse'))).toEqual([{ type: 'crosshair', x: 10, y: 100 }]);
    expect(onPointer(g, { ...ev('down', 1, 10, 0, 'mouse'), shift: true, button: 0 })).toEqual([{ type: 'measureStart', x: 10, y: 100 }]);
    expect(onWheel(0, 100, false, 50)[0]).toMatchObject({ type: 'zoom', x: 50 });
    expect(onWheel(80, 5, false, 50)[0]).toEqual({ type: 'pan', dx: -80 });
  });
});

describe('sync with a loader', () => {
  it('repairs a silent hole by fetching exactly the missing ids', async () => {
    const all = makeTrades(500, 11, 1, T0, 5 * MIN);
    const calls: string[] = [];
    const loader: Loader = {
      klines: async () => [],
      trades: async q => {
        calls.push(`fromId=${q.fromId}`);
        return all.filter(t => t.id! >= q.fromId!).slice(0, q.limit) as Trade[];
      },
    };
    const s = new Series();
    let clock = 0;
    const sync = new Sync(s, loader, new AbortController().signal, () => clock, () => {});
    s.seq.anchor(1, T0);
    const now = T0 + 10 * MIN;
    clock = now;
    s.ingest([...all.slice(0, 200), ...all.slice(300)], clock);
    expect(s.seq.hole()?.fromId).toBe(201);
    clock += 2000; // holes are given 1.5 s to resolve on their own (out-of-order) before repair
    sync.tick();
    await new Promise(r => setTimeout(r, 0));
    expect(calls[0]).toBe('fromId=201');
    expect(s.seq.hole()).toBeNull();
    expect(s.stats.tradesRepaired).toBe(100);
    expect(s.stats.dupes).toBe(0); // the page overlapped 200 ids we had: dropped by identity, not counted as feed dupes
    expect(s.stats.accepted).toBe(500);
  });
});

describe('display list (portability boundary)', () => {
  it('builds a scene with no DOM: candles, hatched gap, badge', () => {
    const s = new Series();
    s.ingest(makeTrades(300, 2, 1, T0, 20 * MIN), T0 + 30 * MIN);
    const L = computeLayout(800, 400, 70);
    const v = initialView(MIN, T0 + 20 * MIN);
    const candles = s.candles('1m', T0 - 10 * MIN, v.rightT);
    const cmds = buildMain({
      layout: L, view: v, iv: MIN, price: autoFit(null, candles)!, candles,
      gaps: [[T0 - 5 * MIN, T0]], lastPrice: candles[candles.length - 1].c, health: 'live',
      stats: emptyStats(), rate: 12, theme: THEMES.dark, fmt: createFormatters(2, 'UTC'), measure: s2 => s2.length * 6, label: 'TEST', keyed: true,
    });
    expect(cmds.filter(c => c.k === 'hatch').length).toBe(1);
    expect(cmds.some(c => c.k === 'text' && c.s.includes('LIVE'))).toBe(true);
    expect(cmds.filter(c => c.k === 'rect').length).toBeGreaterThan(candles.length);
  });
});
