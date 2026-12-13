import type { Kline, Trade } from '../src/core/types';

/** Deterministic PRNG (mulberry32) so failures reproduce. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const T0 = Date.UTC(2026, 11, 13, 10, 0, 0);
export const MIN = 60_000;

/** A realistic stream: contiguous ids, several trades per ms, identical (t, price, size) pairs that are DIFFERENT trades. */
export function makeTrades(n: number, seed = 1, startId = 1000, t0 = T0, spanMs = 30 * MIN): Trade[] {
  const r = rng(seed);
  const out: Trade[] = [];
  let t = t0, p = 48_000;
  for (let i = 0; i < n; i++) {
    if (i > 0 && r() < 0.03) {
      // one taker order filling two makers: same ms, price and size, different trade ids
      out.push({ ...out[i - 1], id: startId + i });
      continue;
    }
    if (r() > 0.3) t += Math.floor(r() * (2 * spanMs / n)); // ~30% share the previous millisecond
    p = Math.max(1, p + (r() - 0.5) * 20);
    const price = Math.round(p * 100) / 100;
    const size = r() < 0.2 ? 0.001 : Math.round(r() * 1000) / 10000; // round lots repeat
    out.push({ t, price, size, id: startId + i });
  }
  return out;
}

export function shuffle<T>(arr: T[], seed: number): T[] {
  const r = rng(seed);
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Reference aggregation: sort by (t, id), fold. The thing every arrival order must converge to. */
export function reference(trades: Trade[], iv: number): Kline[] {
  const s = [...trades].sort((a, b) => a.t - b.t || a.id! - b.id!);
  const out: Kline[] = [];
  for (const tr of s) {
    const b = Math.floor(tr.t / iv) * iv;
    const c = out[out.length - 1];
    if (!c || c.t !== b) out.push({ t: b, o: tr.price, h: tr.price, l: tr.price, c: tr.price, v: tr.size });
    else { c.h = Math.max(c.h, tr.price); c.l = Math.min(c.l, tr.price); c.c = tr.price; c.v += tr.size; }
  }
  return out;
}
