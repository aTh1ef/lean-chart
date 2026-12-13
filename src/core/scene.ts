import type { Candle, Health, Stats } from './types';
import type { Theme } from './theme';
import type { PriceRange, ViewState } from './view';
import { niceTicks, pOf, tOf, timeTicks, xOf, yOf } from './view';

/**
 * Display list: what to draw, in CSS pixels. The core produces it; a painter (Canvas 2D today,
 * a Flutter CustomPainter later) only executes it. This is the portability boundary.
 */
export type Cmd =
  | { k: 'rect'; x: number; y: number; w: number; h: number; fill: string }
  | { k: 'strokeRect'; x: number; y: number; w: number; h: number; stroke: string; dash?: number[] }
  | { k: 'line'; x1: number; y1: number; x2: number; y2: number; stroke: string; width?: number; dash?: number[] }
  | { k: 'hatch'; x: number; y: number; w: number; h: number; color: string }
  | { k: 'text'; x: number; y: number; s: string; fill: string; font: string; align: 'left' | 'center' | 'right'; baseline: 'top' | 'middle' | 'bottom' }
  | { k: 'clip'; x: number; y: number; w: number; h: number }
  | { k: 'unclip' };

export interface Layout {
  w: number;
  h: number;
  plotW: number;
  plotH: number;
  axisW: number;
  timeH: number;
  stripH: number;
  volH: number;
}

export interface Formatters {
  price(p: number): string;
  volume(v: number): string;
  time(t: number, stepMs: number): string;
  full(t: number): string;
  duration(ms: number): string;
}

export type MeasureText = (s: string, font: string) => number;

export function computeLayout(w: number, h: number, axisW: number, volume = true): Layout {
  const timeH = 24, stripH = 6;
  const plotW = Math.max(1, w - axisW);
  const plotH = Math.max(1, h - timeH - stripH);
  return { w, h, plotW, plotH, axisW, timeH, stripH, volH: volume ? Math.round(plotH * 0.18) : 0 };
}

export interface MainInput {
  layout: Layout;
  view: ViewState;
  iv: number;
  price: PriceRange;
  candles: readonly Candle[];
  gaps: ReadonlyArray<[number, number]>;
  lastPrice: number | null;
  health: Health;
  stats: Stats;
  rate: number;
  theme: Theme;
  fmt: Formatters;
  measure: MeasureText;
  label: string;
  /** feed has trade ids (dupes are provable) */
  keyed: boolean;
}

export function buildMain(inp: MainInput): Cmd[] {
  const { layout: L, view: v, iv, price: r, candles, theme: th, fmt } = inp;
  const out: Cmd[] = [];
  const priceTop = 8, priceH = L.plotH - L.volH - 12;
  const y = (p: number) => yOf(r, priceTop, priceH, p);
  out.push({ k: 'rect', x: 0, y: 0, w: L.w, h: L.h, fill: th.bg });

  // grid
  const pt = niceTicks(r.min, r.max, Math.max(2, Math.floor(priceH / 48)));
  const tt = timeTicks(v, L.plotW, 90);
  for (const p of pt) out.push({ k: 'line', x1: 0, y1: Math.round(y(p)) + 0.5, x2: L.plotW, y2: Math.round(y(p)) + 0.5, stroke: th.grid });
  for (const t of tt.ticks) {
    const x = Math.round(xOf(v, L.plotW, t)) + 0.5;
    out.push({ k: 'line', x1: x, y1: 0, x2: x, y2: L.plotH, stroke: th.grid });
  }

  out.push({ k: 'clip', x: 0, y: 0, w: L.plotW, h: L.plotH });

  // unknown data: hatched, never interpolated
  for (const [a, b] of inp.gaps) {
    const x1 = xOf(v, L.plotW, a), x2 = xOf(v, L.plotW, b);
    if (x2 - x1 >= 0.5) out.push({ k: 'hatch', x: x1, y: 0, w: x2 - x1, h: L.plotH, color: th.missing });
  }

  // volume
  let vmax = 0;
  for (const c of candles) if (c.v > vmax) vmax = c.v;
  const barPx = iv / v.msPerPx;
  const bodyW = Math.max(1, Math.min(barPx * 0.72, barPx - 1));
  for (const c of candles) {
    if (!vmax || c.v <= 0) continue;
    const xc = xOf(v, L.plotW, c.t + iv / 2);
    const hgt = Math.max(1, (c.v / vmax) * (L.volH - 2));
    out.push({ k: 'rect', x: xc - bodyW / 2, y: L.plotH - hgt, w: bodyW, h: hgt, fill: (c.c >= c.o ? th.up : th.down) + '55' });
  }

  // candles
  for (const c of candles) {
    const xc = Math.round(xOf(v, L.plotW, c.t + iv / 2)) + 0.5;
    const up = c.c >= c.o;
    const col = up ? th.up : th.down;
    if (c.v === 0 && c.n === 0 && c.o === c.h && c.h === c.l && c.l === c.c) {
      // the exchange reported "no trades": a flat tick, not a fake candle
      out.push({ k: 'line', x1: xc - bodyW / 2, y1: Math.round(y(c.c)) + 0.5, x2: xc + bodyW / 2, y2: Math.round(y(c.c)) + 0.5, stroke: th.text });
      continue;
    }
    if (c.prev) {
      const p = c.prev;
      const pt0 = y(Math.max(p.o, p.c)), pb = y(Math.min(p.o, p.c));
      out.push({ k: 'strokeRect', x: xc - bodyW / 2 - 2, y: pt0 - 2, w: bodyW + 4, h: Math.max(1, pb - pt0) + 4, stroke: th.revised, dash: [2, 2] });
    }
    out.push({ k: 'line', x1: xc, y1: y(c.h), x2: xc, y2: y(c.l), stroke: col });
    const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
    out.push({ k: 'rect', x: xc - bodyW / 2, y: top, w: bodyW, h: Math.max(1, bot - top), fill: col });
    if (c.rev > 0) out.push({ k: 'rect', x: xc - 2, y: y(c.h) - 7, w: 4, h: 4, fill: th.revised });
  }

  // last price line
  if (inp.lastPrice !== null) {
    const ly = Math.round(y(inp.lastPrice)) + 0.5;
    out.push({ k: 'line', x1: 0, y1: ly, x2: L.plotW, y2: ly, stroke: th.textStrong + '66', dash: [3, 3] });
  }
  out.push({ k: 'unclip' });

  // price axis
  out.push({ k: 'rect', x: L.plotW, y: 0, w: L.axisW, h: L.h, fill: th.bg });
  out.push({ k: 'line', x1: L.plotW + 0.5, y1: 0, x2: L.plotW + 0.5, y2: L.plotH, stroke: th.grid });
  for (const p of pt) {
    const yy = y(p);
    if (yy < 6 || yy > priceTop + priceH + 4) continue;
    out.push({ k: 'text', x: L.plotW + 6, y: yy, s: fmt.price(p), fill: th.text, font: th.font, align: 'left', baseline: 'middle' });
  }
  if (inp.lastPrice !== null) {
    const ly = y(inp.lastPrice);
    const last = candles[candles.length - 1];
    const col = last && last.c < last.o ? th.down : th.up;
    out.push({ k: 'rect', x: L.plotW, y: ly - 9, w: L.axisW, h: 18, fill: col });
    out.push({ k: 'text', x: L.plotW + 6, y: ly, s: fmt.price(inp.lastPrice), fill: '#fff', font: th.fontBold, align: 'left', baseline: 'middle' });
  }

  // coverage strip: green = proven complete, hatched red = unknown, amber = corrected by the exchange
  const sy = L.plotH;
  out.push({ k: 'rect', x: 0, y: sy, w: L.plotW, h: L.stripH, fill: th.covered + '88' });
  for (const [a, b] of inp.gaps) {
    const x1 = Math.max(0, xOf(v, L.plotW, a)), x2 = Math.min(L.plotW, xOf(v, L.plotW, b));
    if (x2 > x1) out.push({ k: 'rect', x: x1, y: sy, w: Math.max(1, x2 - x1), h: L.stripH, fill: th.missing });
  }
  // amber = this bar was filled from REST after the live feed missed it (or corrected by it);
  // blue dot above = ticks for this bar arrived after a newer bar had started
  for (const c of candles) {
    const x1 = xOf(v, L.plotW, c.t);
    if (c.rev > 0 || c.repaired) out.push({ k: 'rect', x: x1, y: sy, w: Math.max(2, barPx), h: L.stripH, fill: th.revised });
    if (c.late > 0) out.push({ k: 'rect', x: xOf(v, L.plotW, c.t + iv / 2) - 2, y: sy - 5, w: 4, h: 4, fill: th.late });
  }

  // time axis
  const ty = L.plotH + L.stripH;
  out.push({ k: 'rect', x: 0, y: ty, w: L.w, h: L.timeH, fill: th.bg });
  for (const t of tt.ticks) {
    const x = xOf(v, L.plotW, t);
    if (x < 20 || x > L.plotW - 20) continue;
    out.push({ k: 'text', x, y: ty + L.timeH / 2, s: fmt.time(t, tt.step), fill: th.text, font: th.font, align: 'center', baseline: 'middle' });
  }

  // health badge
  out.push(...badge(inp));
  return out;
}

function badge(inp: MainInput): Cmd[] {
  const th = inp.theme, s = inp.stats;
  const label: Record<Health, [string, string]> = {
    loading: ['LOADING', th.text],
    live: ['LIVE', th.up],
    repairing: ['REPAIRING', th.revised],
    stale: ['STALE', th.revised],
    reconnecting: ['RECONNECTING', th.down],
  };
  const [txt, col] = label[inp.health];
  const line1 = `${inp.label}  ${txt}${inp.health === 'live' ? `  ${inp.rate.toFixed(0)}/s` : ''}`;
  let line2 = !inp.keyed
    ? `late ${s.late} · bars repaired ${s.barsRepaired} · ticks ${s.accepted}${s.rejected ? ` · rejected ${s.rejected}` : ''} · no trade ids: repeats are normal, not dupes`
    : `dupes ${s.dupes} · late ${s.late} · holes ${s.holesFound} · repaired ${s.tradesRepaired} · verified ${s.verified} · corrected ${s.revised}${s.rejected ? ` · rejected ${s.rejected}` : ''}`;
  // narrow screens (phones): drop the explanatory tail rather than clip the counters
  if (inp.measure(line2, th.font) + 30 > inp.layout.plotW - 16) line2 = line2.replace(/ · no trade ids.*$/, '');
  const w = Math.max(inp.measure(line1, th.fontBold), inp.measure(line2, th.font)) + 30;
  return [
    { k: 'rect', x: 8, y: 8, w, h: 38, fill: th.panel },
    { k: 'rect', x: 16, y: 17, w: 7, h: 7, fill: col },
    { k: 'text', x: 30, y: 21, s: line1, fill: th.textStrong, font: th.fontBold, align: 'left', baseline: 'middle' },
    { k: 'text', x: 16, y: 37, s: line2, fill: th.text, font: th.font, align: 'left', baseline: 'middle' },
  ];
}

export interface OverlayInput {
  layout: Layout;
  view: ViewState;
  iv: number;
  price: PriceRange;
  candles: readonly Candle[];
  crosshair: { x: number; y: number } | null;
  measure: { t1: number; p1: number; t2: number; p2: number; live?: boolean; pinned?: boolean } | null;
  theme: Theme;
  fmt: Formatters;
  measureText: MeasureText;
}

export function candleAt(candles: readonly Candle[], t: number, iv: number): Candle | undefined {
  let lo = 0, hi = candles.length;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (candles[m].t + iv <= t) lo = m + 1; else hi = m; }
  const c = candles[lo];
  return c && c.t <= t ? c : undefined;
}

export function buildOverlay(inp: OverlayInput): Cmd[] {
  const { layout: L, view: v, iv, price: r, theme: th, fmt } = inp;
  const out: Cmd[] = [];
  const priceTop = 8, priceH = L.plotH - L.volH - 12;

  if (inp.measure) out.push(...measureBox(inp, priceTop, priceH));

  const ch = inp.crosshair;
  if (!ch || ch.x < 0 || ch.x > L.plotW || ch.y < 0 || ch.y > L.plotH) return out;
  const t = tOf(v, L.plotW, ch.x);
  const c = candleAt(inp.candles, t, iv);
  const snapX = c ? Math.round(xOf(v, L.plotW, c.t + iv / 2)) + 0.5 : ch.x;
  out.push({ k: 'line', x1: snapX, y1: 0, x2: snapX, y2: L.plotH, stroke: th.cross, dash: [4, 4] });
  out.push({ k: 'line', x1: 0, y1: Math.round(ch.y) + 0.5, x2: L.plotW, y2: Math.round(ch.y) + 0.5, stroke: th.cross, dash: [4, 4] });
  const p = pOf(r, priceTop, priceH, ch.y);
  out.push({ k: 'rect', x: L.plotW, y: ch.y - 9, w: L.axisW, h: 18, fill: th.labelBg });
  out.push({ k: 'text', x: L.plotW + 6, y: ch.y, s: fmt.price(p), fill: th.labelText, font: th.font, align: 'left', baseline: 'middle' });
  const tl = fmt.full(c ? c.t : t);
  const tw = inp.measureText(tl, th.font) + 14;
  const ty = L.plotH + L.stripH;
  out.push({ k: 'rect', x: snapX - tw / 2, y: ty, w: tw, h: L.timeH, fill: th.labelBg });
  out.push({ k: 'text', x: snapX, y: ty + L.timeH / 2, s: tl, fill: th.labelText, font: th.font, align: 'center', baseline: 'middle' });

  // OHLCV readout
  if (c) {
    const chg = c.o ? ((c.c - c.o) / c.o) * 100 : 0;
    const col = c.c >= c.o ? th.up : th.down;
    let s = `O ${fmt.price(c.o)}  H ${fmt.price(c.h)}  L ${fmt.price(c.l)}  C ${fmt.price(c.c)}  ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%${c.v > 0 ? `  V ${fmt.volume(c.v)}` : ''}`;
    if (c.repaired) s += '  · repaired from REST';
    if (c.late) s += `  · ${c.late} late tick${c.late > 1 ? 's' : ''}`;
    if (c.rev > 0 && c.prev) s += `  · corrected (live close was ${fmt.price(c.prev.c)}, vol ${fmt.volume(c.prev.v)})`;
    else if (c.src === 'derived') s += '  · forming';
    else if (c.sealed) s += c.n > 0 ? '  · verified' : '';
    out.push({ k: 'rect', x: 8, y: 50, w: inp.measureText(s, th.font) + 16, h: 20, fill: th.panel });
    out.push({ k: 'text', x: 16, y: 60, s, fill: col, font: th.font, align: 'left', baseline: 'middle' });
  }
  return out;
}

function measureBox(inp: OverlayInput, priceTop: number, priceH: number): Cmd[] {
  const { layout: L, view: v, iv, price: r, theme: th, fmt } = inp;
  const m = inp.measure!;
  const x1 = xOf(v, L.plotW, m.t1), x2 = xOf(v, L.plotW, m.t2);
  const y1 = yOf(r, priceTop, priceH, m.p1), y2 = yOf(r, priceTop, priceH, m.p2);
  const up = m.p2 >= m.p1;
  const out: Cmd[] = [
    { k: 'rect', x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), fill: up ? th.measureUp : th.measureDown },
    { k: 'line', x1, y1, x2, y2, stroke: up ? th.up : th.down, width: 1.5 },
  ];
  const [ta, tb] = m.t1 <= m.t2 ? [m.t1, m.t2] : [m.t2, m.t1];
  let bars = 0, vol = 0, hi = -Infinity, lo = Infinity;
  for (const c of inp.candles) {
    if (c.t + iv <= ta || c.t > tb) continue;
    bars++; vol += c.v; hi = Math.max(hi, c.h); lo = Math.min(lo, c.l);
  }
  const d = m.p2 - m.p1;
  const pct = m.p1 ? (d / m.p1) * 100 : 0;
  const lines = [
    `${d >= 0 ? '+' : ''}${fmt.price(d)}  (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`,
    `${bars} bars · ${fmt.duration(tb - ta)}`,
    `${vol > 0 ? `vol ${fmt.volume(vol)}  ·  ` : ''}${bars ? `range ${fmt.price(lo)} – ${fmt.price(hi)}` : ''}`,
  ];
  if (m.pinned) lines.push(m.live ? 'PINNED · tracking live price · Esc clears' : 'PINNED · Esc clears');
  const w = Math.max(...lines.map(s => inp.measureText(s, th.font))) + 16;
  const bx = Math.min(Math.max(4, x2 + 10), L.plotW - w - 4), by = Math.min(Math.max(4, y2 - 30), L.plotH - 76);
  out.push({ k: 'rect', x: bx, y: by, w, h: 6 + lines.length * 16, fill: th.panel });
  lines.forEach((s, i) => out.push({ k: 'text', x: bx + 8, y: by + 10 + i * 16, s, fill: i === 0 ? (up ? th.up : th.down) : th.textStrong, font: i === 0 ? th.fontBold : th.font, align: 'left', baseline: 'middle' }));
  return out;
}
