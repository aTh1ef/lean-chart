import { describe, expect, it } from 'vitest';
import { Series } from '../src/core/series';
import { MIN, T0, makeTrades, reference, rng, shuffle } from './helpers';

/**
 * The headline guarantee: for ANY arrival order, with ANY duplicates and any batching,
 * the candles equal the reference built from the clean, sorted stream.
 */
describe('order-independent convergence', () => {
  const trades = makeTrades(4000, 7);
  const ref = reference(trades, MIN);
  const now = trades[trades.length - 1].t + 10 * MIN;

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`permutation #${seed} with 25% duplicates matches the reference`, () => {
      const r = rng(seed * 101);
      const dupes = trades.filter(() => r() < 0.25);
      const noisy = shuffle([...trades, ...dupes], seed);
      const s = new Series();
      s.seq.anchor(trades[0].id!, T0);
      // random batch sizes, like real socket bursts
      for (let i = 0; i < noisy.length;) {
        const n = 1 + Math.floor(r() * 40);
        s.ingest(noisy.slice(i, i + n), now);
        i += n;
      }
      const got = s.m1.candles;
      expect(got.length).toBe(ref.length);
      got.forEach((c, i) => {
        const e = ref[i];
        expect(c.t).toBe(e.t);
        expect(c.o).toBe(e.o);
        expect(c.h).toBe(e.h);
        expect(c.l).toBe(e.l);
        expect(c.c).toBe(e.c);
        expect(c.v).toBeCloseTo(e.v, 9);
      });
      expect(s.stats.dupes).toBe(dupes.length);
      expect(s.stats.accepted).toBe(trades.length);
      // contiguous ids => proven complete from T0 to the last trade, no holes
      expect(s.seq.hole()).toBeNull();
      expect(s.m1.coverage.covers(T0, trades[trades.length - 1].t)).toBe(true);
    });
  }

  it('content-based dedupe would be wrong: identical (t, price, size) trades exist and are all kept', () => {
    const key = (t: { t: number; price: number; size: number }) => `${t.t}|${t.price}|${t.size}`;
    const seen = new Set<string>();
    let collisions = 0;
    for (const t of trades) { if (seen.has(key(t))) collisions++; seen.add(key(t)); }
    expect(collisions).toBeGreaterThan(0);
    const s = new Series();
    s.ingest(trades, now);
    expect(s.stats.dupes).toBe(0);
    expect(s.stats.accepted).toBe(trades.length);
  });

  it('works before the sequence is anchored (live trades arriving before history)', () => {
    const s = new Series();
    s.ingest(shuffle([...trades, ...trades.slice(0, 300)], 9), now);
    expect(s.m1.candles.map(c => c.c)).toEqual(ref.map(c => c.c));
    expect(s.stats.dupes).toBe(300);
  });
});
