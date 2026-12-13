import { describe, expect, it } from 'vitest';
import { Series } from '../src/core/series';
import { RangeSet } from '../src/core/coverage';
import { bucketStart, TF_MS } from '../src/core/timeframes';
import { MIN, T0, makeTrades, reference } from './helpers';

const NOW = T0 + 120 * MIN;

describe('update rules', () => {
  it('a late trade corrects the open, but never steals the close', () => {
    const s = new Series();
    s.ingest([{ t: T0 + 20_000, price: 101, size: 1, id: 2 }, { t: T0 + 40_000, price: 103, size: 1, id: 3 }], NOW);
    s.ingest([{ t: T0 + 1_000, price: 99, size: 1, id: 1 }], NOW); // arrives last, happened first
    const c = s.m1.candles[0];
    expect([c.o, c.h, c.l, c.c, c.v]).toEqual([99, 103, 99, 103, 3]);
    expect(s.stats.late).toBe(1);
  });

  it('same millisecond: the trade id decides order', () => {
    const s = new Series();
    s.ingest([{ t: T0 + 5, price: 2, size: 1, id: 11 }, { t: T0 + 5, price: 1, size: 1, id: 10 }], NOW);
    expect(s.m1.candles[0].o).toBe(1);
    expect(s.m1.candles[0].c).toBe(2);
  });

  it('a closed REST kline REPLACES a live-built bucket (no double-counted volume) and seals it', () => {
    const s = new Series();
    s.ingest([{ t: T0 + 1000, price: 100, size: 4.1, id: 1 }], NOW);
    s.ingestKlines('1m', [{ t: T0, o: 100, h: 101, l: 99, c: 100.5, v: 12.3 }], NOW);
    const c = s.m1.candles[0];
    expect(c.v).toBe(12.3); // not 16.4
    expect(c.sealed).toBe(true);
    // a trade for a sealed bucket is already included in the kline
    s.ingest([{ t: T0 + 2000, price: 500, size: 9, id: 2 }], NOW);
    expect(c.v).toBe(12.3);
    expect(c.h).toBe(101);
    expect(s.stats.ignoredSealed).toBe(1);
  });

  it('when the exchange disagrees with what we built live, the correction is recorded with a ghost', () => {
    const s = new Series();
    s.ingest([{ t: T0 + 1000, price: 100, size: 1, id: 1 }], NOW);
    const r = s.ingestKlines('1m', [{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }], NOW);
    expect(r).toEqual({ verified: 1, revised: 0 });
    const s2 = new Series();
    s2.ingest([{ t: T0 + 1000, price: 100, size: 1, id: 1 }], NOW);
    const r2 = s2.ingestKlines('1m', [{ t: T0, o: 100, h: 102, l: 99, c: 101, v: 3 }], NOW);
    expect(r2).toEqual({ verified: 0, revised: 1 });
    const c = s2.m1.candles[0];
    expect(c.rev).toBe(1);
    expect(c.prev).toMatchObject({ c: 100, v: 1 });
    expect(c.c).toBe(101);
  });

  it('open (unfinished) klines are ignored: the open bucket comes from trades only', () => {
    const s = new Series();
    const open = bucketStart(NOW, MIN);
    s.ingestKlines('1m', [{ t: open, o: 1, h: 1, l: 1, c: 1, v: 1 }], NOW);
    expect(s.m1.candles.length).toBe(0);
  });

  it('rejects garbage and future-stamped trades', () => {
    const s = new Series();
    s.ingest([
      { t: NOW + 86_400_000, price: 1, size: 1, id: 1 },
      { t: T0, price: NaN, size: 1, id: 2 },
      { t: T0, price: -5, size: 1, id: 3 },
      { t: T0, price: 5, size: -1, id: 4 },
    ], NOW);
    expect(s.stats.rejected).toBe(4);
    expect(s.m1.candles.length).toBe(0);
  });

  it('respects clock skew: "future" is measured on server time', () => {
    const s = new Series();
    s.clockOffset = 1100; // this machine runs 1.1 s behind the exchange (measured)
    s.ingest([{ t: NOW + 4000 + 1100, price: 1, size: 1, id: 1 }], NOW);
    expect(s.stats.rejected).toBe(0);
  });

  it('feeds without ids are accepted and counted, never content-deduped', () => {
    const s = new Series();
    const t = { t: T0 + 1, price: 1, size: 1 };
    s.ingest([t, t], NOW);
    expect(s.stats.unkeyed).toBe(2);
    expect(s.m1.candles[0].v).toBe(2);
  });
});

describe('sequence holes and coverage', () => {
  it('a missing id range is detected, and repairing it closes the hole and the coverage gap', () => {
    const trades = makeTrades(200, 3);
    const s = new Series();
    s.seq.anchor(trades[0].id!, T0);
    const missing = trades.slice(80, 120);
    s.ingest([...trades.slice(0, 80), ...trades.slice(120)], NOW);
    expect(s.seq.hole()).toEqual({ fromId: missing[0].id, toId: missing[missing.length - 1].id, toT: trades[120].t });
    expect(s.stats.holesFound).toBe(1);
    expect(s.m1.coverage.covers(T0, trades[199].t)).toBe(false);
    s.ingest(missing, NOW, 'repair');
    expect(s.seq.hole()).toBeNull();
    expect(s.stats.tradesRepaired).toBe(40);
    expect(s.m1.coverage.covers(T0, trades[199].t)).toBe(true);
    const ref = reference(trades, MIN);
    expect(s.m1.candles.map(c => c.v.toFixed(8))).toEqual(ref.map(c => c.v.toFixed(8)));
  });

  it('quiet time inside proven coverage is NOT a gap; time outside coverage is', () => {
    const s = new Series();
    s.seq.anchor(1, T0);
    s.ingest([{ t: T0 + 1000, price: 1, size: 1, id: 1 }, { t: T0 + 10 * MIN, price: 1, size: 1, id: 2 }], NOW);
    // 10 quiet minutes, but ids 1 -> 2 are contiguous: nothing was missed
    expect(s.gaps('1m', T0, T0 + 10 * MIN, -Infinity)).toEqual([]);
    expect(s.gaps('1m', T0 - 5 * MIN, T0, -Infinity)).toEqual([[T0 - 5 * MIN, T0]]);
  });

  it('RangeSet merges, finds gaps, and trims', () => {
    const r = new RangeSet();
    r.add(10, 20); r.add(30, 40); r.add(20, 25); r.add(5, 8);
    expect(r.ranges).toEqual([[5, 8], [10, 25], [30, 40]]);
    expect(r.gaps(0, 50)).toEqual([[0, 5], [8, 10], [25, 30], [40, 50]]);
    expect(r.covers(11, 24)).toBe(true);
    r.dropBefore(12);
    expect(r.ranges[0]).toEqual([12, 25]);
  });
});

describe('timeframes', () => {
  it('buckets are UTC-aligned; weeks start Monday (Binance)', () => {
    expect(new Date(bucketStart(T0 + 5 * 3600_000 + 123, TF_MS['1d'])).toISOString()).toBe('2026-12-13T00:00:00.000Z');
    const wk = bucketStart(T0, TF_MS['1w']);
    expect(new Date(wk).getUTCDay()).toBe(1);
    expect(new Date(wk).toISOString()).toBe('2026-12-07T00:00:00.000Z');
  });

  it('higher timeframe tail is derived from 1m and equals the aggregate of its minutes', () => {
    const trades = makeTrades(3000, 5, 1, T0, 150 * MIN);
    const s = new Series();
    s.ingest(trades, T0 + 300 * MIN);
    const h1 = s.candles('1h', T0, T0 + 4 * 60 * MIN);
    const ref = reference(trades, TF_MS['1h']);
    expect(h1.length).toBe(ref.length);
    h1.forEach((c, i) => {
      expect([c.t, c.o, c.h, c.l, c.c]).toEqual([ref[i].t, ref[i].o, ref[i].h, ref[i].l, ref[i].c]);
      expect(c.v).toBeCloseTo(ref[i].v, 8);
      expect(c.src).toBe('derived');
    });
  });

  it('sealed higher-timeframe klines are used where they exist, derived only after them', () => {
    const s = new Series();
    const now = T0 + 3 * 3600_000 + 5 * MIN;
    s.ingestKlines('1h', [{ t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }], now);
    s.ingest([{ t: T0 + 3600_000 + 1000, price: 7, size: 1, id: 1 }], now);
    const out = s.candles('1h', T0, now);
    expect(out.map(c => [c.t, c.src])).toEqual([[T0, 'rest'], [T0 + 3600_000, 'derived']]);
  });
});
