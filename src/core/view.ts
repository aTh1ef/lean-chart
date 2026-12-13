import type { Candle } from './types';
import { bucketStart } from './timeframes';

/**
 * Coordinate mapping. Continuous time on x (holes stay visible, which the integrity layer needs);
 * an index-based axis (collapsed weekends) was considered and rejected for 24/7 crypto.
 *
 *   x(t) = plotW - (rightT - t) / msPerPx
 *   t(x) = rightT - (plotW - x) * msPerPx
 *   y(p) = top + (max - p) / (max - min) * height
 */
export interface ViewState {
  rightT: number;
  msPerPx: number;
  followLive: boolean;
  rightPadBars: number;
}

export interface PriceRange { min: number; max: number; }

export const MIN_BAR_PX = 1.5;
export const MAX_BAR_PX = 60;

export const xOf = (v: ViewState, plotW: number, t: number) => plotW - (v.rightT - t) / v.msPerPx;
export const tOf = (v: ViewState, plotW: number, x: number) => v.rightT - (plotW - x) * v.msPerPx;
export const yOf = (r: PriceRange, top: number, h: number, p: number) => top + ((r.max - p) / (r.max - r.min)) * h;
export const pOf = (r: PriceRange, top: number, h: number, y: number) => r.max - ((y - top) / h) * (r.max - r.min);

export function clampMsPerPx(msPerPx: number, iv: number): number {
  return Math.min(iv / MIN_BAR_PX, Math.max(iv / MAX_BAR_PX, msPerPx));
}

export function initialView(iv: number, nowT: number): ViewState {
  const v: ViewState = { rightT: 0, msPerPx: iv / 8, followLive: true, rightPadBars: 4 };
  followLive(v, nowT, iv);
  return v;
}

/** Live edge: newest bucket plus a few empty bars of breathing room. Moves by exactly one bar per new candle. */
export function followLive(v: ViewState, nowT: number, iv: number): void {
  if (v.followLive) v.rightT = bucketStart(nowT, iv) + iv + v.rightPadBars * iv;
}

export function pan(v: ViewState, dxPx: number, liveRightT: number): void {
  v.rightT -= dxPx * v.msPerPx;
  // panning back to (or past) the live edge re-engages follow mode
  v.followLive = v.rightT >= liveRightT - v.msPerPx * 2;
  if (v.followLive) v.rightT = liveRightT;
}

/** Zoom keeping the time under the cursor fixed. factor > 1 zooms out. */
export function zoomAt(v: ViewState, plotW: number, x: number, factor: number, iv: number): void {
  const anchorX = v.followLive ? plotW : x; // while following live, zoom around the live edge
  const t = tOf(v, plotW, anchorX);
  v.msPerPx = clampMsPerPx(v.msPerPx * factor, iv);
  v.rightT = t + (plotW - anchorX) * v.msPerPx;
}

/**
 * Timeframe switch: the right edge stays put (users keep their place) and the bar spacing in px is
 * kept, so a higher timeframe shows proportionally more time. Bar width is clamped to 1.5..60 px.
 */
export function switchTimeframe(v: ViewState, plotW: number, newIv: number, nowT: number, oldIv = newIv): void {
  // keep the bar spacing (px per bar) the user chose, so 1m -> 5m shows 5x more time, not 5x fatter bars
  v.msPerPx = clampMsPerPx(v.msPerPx * (newIv / oldIv), newIv);
  void plotW;
  // the right edge stays where the user left it (brief: "keep the right edge anchored"); only the
  // bar width is re-clamped for the new interval
  if (v.followLive) followLive(v, nowT, newIv);
}

/**
 * Auto-fit with hysteresis: refit only when price leaves the range or the range is >30% too loose.
 * Prevents the chart from breathing on every tick (a "layout jump" source).
 */
export function autoFit(cur: PriceRange | null, candles: readonly Candle[]): PriceRange | null {
  let lo = Infinity, hi = -Infinity;
  for (const c of candles) { if (c.l < lo) lo = c.l; if (c.h > hi) hi = c.h; }
  if (!Number.isFinite(lo)) return cur;
  const pad = (hi - lo) * 0.1 || hi * 0.001 || 1;
  const target = { min: lo - pad, max: hi + pad };
  if (!cur) return target;
  const inside = lo >= cur.min && hi <= cur.max;
  const tooLoose = target.max - target.min < 0.7 * (cur.max - cur.min);
  return inside && !tooLoose ? cur : target;
}

/** "Nice" tick values: steps of 1, 2 or 5 x 10^k. */
export function niceTicks(min: number, max: number, approxCount: number): number[] {
  const span = max - min;
  if (!(span > 0)) return [];
  const raw = span / Math.max(1, approxCount);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) out.push(+v.toFixed(10));
  return out;
}

const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const TIME_STEPS = [MIN, 5 * MIN, 15 * MIN, 30 * MIN, H, 2 * H, 4 * H, 6 * H, 12 * H, D, 2 * D, 7 * D, 14 * D, 30 * D, 91 * D, 365 * D];

/** Time-axis ticks at least `minPx` apart, aligned to UTC multiples of the step. */
export function timeTicks(v: ViewState, plotW: number, minPx: number): { step: number; ticks: number[] } {
  const step = TIME_STEPS.find(s => s / v.msPerPx >= minPx) ?? TIME_STEPS[TIME_STEPS.length - 1];
  const left = tOf(v, plotW, 0);
  const ticks: number[] = [];
  for (let t = Math.ceil(left / step) * step; t <= v.rightT; t += step) ticks.push(t);
  return { step, ticks };
}
