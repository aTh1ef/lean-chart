// Rules for keyless price ticks (Twelve Data): no trade ids, no size, timestamp = minute start.
import { describe, expect, it } from 'vitest';
import { Series } from '../src/core/series';

const MIN = 60_000;
const M = Date.UTC(2026, 11, 13, 12, 0); // a minute start
const NOW = M + 10 * MIN;
const tick = (t: number, price: number) => ({ t, price, size: 0 });

describe('keyless ticks', () => {
  it('A→B→A inside one minute closes at A: repeats are real prices, not duplicates', () => {
    const s = new Series();
    s.ingest([tick(M, 100), tick(M, 101), tick(M, 100)], NOW);
    const c = s.m1.candles[0];
    expect(c).toMatchObject({ o: 100, h: 101, l: 100, c: 100, late: 0 });
    expect(s.stats.dupes).toBe(0);
  });

  it('an in-order stream across a minute boundary gives clean bars and no late ticks', () => {
    const s = new Series();
    s.ingest([tick(M, 100), tick(M, 102), tick(M + MIN, 103), tick(M + MIN, 101)], NOW);
    expect(s.m1.candles.map(c => [c.o, c.h, c.l, c.c])).toEqual([[100, 102, 100, 102], [103, 103, 101, 101]]);
    expect(s.stats.late).toBe(0);
  });

  it('a tick for minute M arriving during M+1 keeps M\'s close, may widen its range, and is counted late', () => {
    const s = new Series();
    s.ingest([tick(M, 100), tick(M, 102), tick(M + MIN, 103)], NOW);
    s.ingest([tick(M, 99)], NOW); // late: would have become M's close under "last arrival wins"
    const [m, m1] = s.m1.candles;
    expect(m).toMatchObject({ o: 100, h: 102, l: 99, c: 102, late: 1 });
    expect(m1.c).toBe(103);
    expect(s.stats.late).toBe(1);
  });

  it('replaying the last 50 ticks (chaos "Dup 50") leaves every bar unchanged', () => {
    const s = new Series();
    const ticks = Array.from({ length: 120 }, (_, i) => tick(M + Math.floor(i / 60) * MIN, 100 + Math.sin(i) * 3));
    s.ingest(ticks, NOW);
    const before = JSON.stringify(s.m1.candles.map(c => [c.o, c.h, c.l, c.c]));
    s.ingest(ticks.slice(-50), NOW);
    expect(JSON.stringify(s.m1.candles.map(c => [c.o, c.h, c.l, c.c]))).toBe(before);
  });

  it('coverage comes from receive time: a dropout stays a gap until REST fills it, then those bars are marked repaired', () => {
    const s = new Series({ settleMs: 60_000 });
    s.liveSince = M;
    s.ingest([tick(M, 100)], M + 30_000);
    s.ingest([tick(M + MIN, 101)], M + MIN + 30_000); // covered [M, M+1.5min]
    s.liveSince = null; // socket dropped
    s.liveSince = M + 5 * MIN; // reconnected 3.5 min later
    s.ingest([tick(M + 5 * MIN, 104)], M + 5 * MIN + 10_000);
    const gaps = s.gaps('1m', M, M + 5 * MIN + 10_000, M + 5 * MIN + 10_000);
    expect(gaps).toEqual([[M + MIN + 30_000, M + 5 * MIN]]);
    // backfill delivers the closed bars of the dropout
    const bars = [2, 3].map(i => ({ t: M + i * MIN, o: 102, h: 103, l: 101, c: 102, v: 0 }));
    s.ingestKlines('1m', bars, M + 5 * MIN + 10_000, 'repair');
    expect(s.m1.at(M + 2 * MIN)?.repaired).toBe(true);
    expect(s.stats.barsRepaired).toBe(2);
    // no revision ghosts for keyless feeds: sampled live bars always miss some range
    expect(s.m1.candles.every(c => c.prev === null)).toBe(true);
  });
});
