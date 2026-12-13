import type { Kline, Trade } from '../core/types';
import type { Loader } from '../core/sync';
import type { FeedHandlers, LiveFeed } from './binance';
import { bucketStart } from '../core/timeframes';

/**
 * Offline feed shaped exactly like Twelve Data (keyless ticks stamped with the minute, ~1/s, no
 * volume), for demos without network. The price is a pure function of time, so REST bars and live
 * ticks always agree, and a backfill after a dropout returns the true bars.
 * History has a 20-minute hole the "exchange" never recorded: it must stay hatched, forever.
 */
const MIN = 60_000;

function priceAt(sec: number, base: number): number {
  return base * (1 + 0.02 * Math.sin(sec / 2900) + 0.006 * Math.sin(sec / 410 + 1) + 0.0025 * Math.sin(sec / 61 + 2)
    + 0.0009 * Math.sin(sec * 0.37) + 0.0005 * Math.sin(sec * 1.31 + 0.5));
}

export interface MockOptions { base?: number; holeAgoMin?: number; holeLenMin?: number }

export function mockSource(opts: MockOptions = {}): { loader: Loader; connect(h: FeedHandlers): LiveFeed } {
  const base = opts.base ?? 64_000;
  const startedAt = Date.now();
  const holeTo = bucketStart(startedAt, MIN) - (opts.holeAgoMin ?? 150) * MIN;
  const holeFrom = holeTo - (opts.holeLenMin ?? 20) * MIN;

  const bar = (t: number): Kline => {
    let o = 0, h = -Infinity, l = Infinity, c = 0;
    for (let s = 0; s < 60; s++) {
      const p = priceAt(t / 1000 + s, base);
      if (s === 0) o = p;
      h = Math.max(h, p); l = Math.min(l, p); c = p;
    }
    return { t, o, h, l, c, v: 0 };
  };

  const loader: Loader = {
    settleMs: 2000,
    nativeTfs: ['1m'],
    sealEveryMs: 60_000,
    async klines(_tf, q) {
      const closedEnd = bucketStart(Date.now() - 2000, MIN); // first minute that is not closed yet
      let from: number, to: number;
      const n = Math.min(q.limit, 5000);
      if (q.startTime !== undefined) { from = bucketStart(q.startTime, MIN); to = Math.min(closedEnd, from + n * MIN); }
      else { to = q.endTime !== undefined ? Math.min(closedEnd, bucketStart(q.endTime, MIN) + MIN) : closedEnd; from = to - n * MIN; }
      const out: Kline[] = [];
      for (let t = from; t < to; t += MIN) if (t < holeFrom || t >= holeTo) out.push(bar(t));
      await new Promise(r => setTimeout(r, 120)); // feel like a network
      return out;
    },
  };

  function connect(h: FeedHandlers): LiveFeed {
    let timer: ReturnType<typeof setInterval> | null = null;
    let reopen: ReturnType<typeof setTimeout> | null = null;
    const start = () => {
      h.onStatus('connecting');
      reopen = setTimeout(() => {
        reopen = null;
        h.onStatus('open');
        timer = setInterval(() => {
          const now = Date.now();
          const tr: Trade = { t: bucketStart(now, MIN), price: priceAt(Math.floor(now / 1000), base), size: 0 };
          h.onTrades([tr]);
        }, 1000);
      }, 300);
    };
    start();
    return {
      kill() {
        if (timer) { clearInterval(timer); timer = null; }
        h.onStatus('closed');
        if (!reopen) reopen = setTimeout(() => { reopen = null; start(); }, 2000);
      },
      close() {
        if (timer) clearInterval(timer);
        if (reopen) clearTimeout(reopen);
        timer = null; reopen = null;
      },
    };
  }

  return { loader, connect };
}
