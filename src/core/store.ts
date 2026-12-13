import type { Candle, Kline, Stats, TfId, Trade } from './types';
import { RangeSet } from './coverage';
import { TF_MS, bucketStart } from './timeframes';

/** (t1,id1) strictly before (t2,id2): time first, id breaks ties within the same millisecond. */
const before = (t1: number, id1: number, t2: number, id2: number) => t1 < t2 || (t1 === t2 && id1 < id2);

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
export const sameOhlcv = (a: Kline, b: Kline) =>
  near(a.o, b.o) && near(a.h, b.h) && near(a.l, b.l) && near(a.c, b.c) && Math.abs(a.v - b.v) <= 1e-7 * Math.max(1, a.v);

export type KlineResult = 'inserted' | 'unchanged' | 'verified' | 'revised';

/**
 * Candles for ONE timeframe, sorted by bucket start. Binary search for lookups;
 * appends are the fast path, out-of-order inserts splice.
 */
export class CandleStore {
  readonly iv: number;
  candles: Candle[] = [];
  coverage = new RangeSet();

  constructor(readonly tf: TfId) {
    this.iv = TF_MS[tf];
  }

  /** index of the first candle with t >= time */
  lowerBound(time: number): number {
    let lo = 0, hi = this.candles.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.candles[mid].t < time) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  at(bucket: number): Candle | undefined {
    const c = this.candles[this.lowerBound(bucket)];
    return c && c.t === bucket ? c : undefined;
  }

  /** Candles with from <= t < to. Returns a view (slice), never the internal array. */
  range(from: number, to: number): Candle[] {
    return this.candles.slice(this.lowerBound(from), this.lowerBound(to));
  }

  get first(): Candle | undefined { return this.candles[0]; }
  get last(): Candle | undefined { return this.candles[this.candles.length - 1]; }

  /** Fold one validated, deduplicated trade into its bucket (rules 4-6). */
  /**
   * Keyless late tick (its minute is no longer the newest): it can only widen the bar's range.
   * It must never set open/close: every tick in a minute carries the same timestamp, so
   * "last to arrive" would silently overwrite a closed minute's close.
   */
  applyLateTick(tr: Trade, stats: Stats): void {
    const c = this.at(bucketStart(tr.t, this.iv));
    stats.late++;
    if (!c || c.sealed) return; // unknown bar: we will not invent one from a single stray price
    c.h = Math.max(c.h, tr.price);
    c.l = Math.min(c.l, tr.price);
    c.late++;
  }

  applyTrade(tr: Trade, stats: Stats): void {
    const b = bucketStart(tr.t, this.iv);
    const id = tr.id ?? -1;
    const i = this.lowerBound(b);
    const c = this.candles[i];
    if (c && c.t === b) {
      if (c.sealed) { stats.ignoredSealed++; return; } // a closed kline already includes this trade
      c.h = Math.max(c.h, tr.price);
      c.l = Math.min(c.l, tr.price);
      c.v += tr.size;
      c.n++;
      if (before(tr.t, id, c.firstT, c.firstId)) { c.o = tr.price; c.firstT = tr.t; c.firstId = id; }
      if (!before(tr.t, id, c.lastT, c.lastId)) { c.c = tr.price; c.lastT = tr.t; c.lastId = id; }
      else stats.late++;
      if (c.src === 'rest') c.src = 'mixed';
      return;
    }
    const p = tr.price;
    this.candles.splice(i, 0, {
      t: b, o: p, h: p, l: p, c: p, v: tr.size, n: 1,
      firstT: tr.t, firstId: id, lastT: tr.t, lastId: id,
      sealed: false, src: 'live', rev: 0, prev: null, late: 0, repaired: false,
    });
    if (i < this.candles.length - 1) stats.late++;
  }

  /**
   * Apply an authoritative CLOSED kline (rule 8): it replaces the bucket wholesale, never adds to it.
   * If we had built the candle from live trades and the exchange disagrees, keep the old shape as a ghost.
   */
  applySealedKline(k: Kline, ghost = true): KlineResult {
    const i = this.lowerBound(k.t);
    const c = this.candles[i];
    if (c && c.t === k.t) {
      if (c.sealed) return 'unchanged';
      const same = sameOhlcv(c, k);
      if (!same && c.n > 0 && ghost) {
        c.prev = { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v };
        c.rev++;
      }
      c.o = k.o; c.h = k.h; c.l = k.l; c.c = k.c; c.v = k.v;
      c.sealed = true;
      c.src = c.n > 0 ? 'mixed' : 'rest';
      this.coverage.add(k.t, k.t + this.iv);
      return c.n === 0 ? 'unchanged' : same ? 'verified' : 'revised';
    }
    this.candles.splice(i, 0, {
      ...k, n: 0, firstT: k.t, firstId: -1, lastT: k.t, lastId: -1,
      sealed: true, src: 'rest', rev: 0, prev: null, late: 0, repaired: false,
    });
    this.coverage.add(k.t, k.t + this.iv);
    return 'inserted';
  }

  /** A still-open bar pushed by the host (brief: pushUpdate(bar)): replaces OHLC, stays unsealed. */
  upsertOpenBar(k: Kline): void {
    const i = this.lowerBound(k.t);
    const c = this.candles[i];
    if (c && c.t === k.t) {
      if (c.sealed) return;
      c.o = k.o; c.h = k.h; c.l = k.l; c.c = k.c; c.v = k.v; c.n = Math.max(1, c.n);
      return;
    }
    this.candles.splice(i, 0, {
      ...k, n: 1, firstT: k.t, firstId: -1, lastT: k.t, lastId: -1,
      sealed: false, src: 'live', rev: 0, prev: null, late: 0, repaired: false,
    });
  }

  /** Memory bound: drop the oldest candles beyond `max`, never inside [keepFrom, +inf). */
  evict(max: number, keepFrom: number): void {
    const extra = this.candles.length - max;
    if (extra <= 0) return;
    const limit = Math.min(extra, this.lowerBound(keepFrom));
    if (limit <= 0) return;
    this.candles.splice(0, limit);
    this.coverage.dropBefore(this.candles[0]?.t ?? Infinity);
  }
}
