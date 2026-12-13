import type { FeedState, Trade } from '../core/types';
import type { FeedHandlers } from './binance';

/**
 * Chaos middleware: sits between ANY feed and the chart and corrupts real data on demand,
 * so the demo shows real data being damaged and then healed. Not part of the core.
 */
export interface Chaos {
  handlers: FeedHandlers;
  /** network drop: status goes 'closed', trades are lost for `ms`, then 'open' again */
  drop(ms: number): void;
  /** silently lose the next n trades (no status change): only the id sequence can notice */
  skip(n: number): void;
  /** re-send the last n trades */
  duplicate(n: number): void;
  /** buffer trades and release them in random order */
  shuffle(on: boolean): void;
  /** hold back ~30% of trades for 2-4 s */
  late(on: boolean): void;
  /** inject garbage: a trade a day in the future and a NaN price */
  garbage(): void;
  close(): void;
}

export function createChaos(target: FeedHandlers): Chaos {
  let dropping = false, skipN = 0, shuffling = false, lateOn = false;
  const recent: Trade[] = [];
  let buf: Trade[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
  };
  const flushTimer = setInterval(() => {
    if (!buf.length) return;
    const out = buf.sort(() => Math.random() - 0.5);
    buf = [];
    target.onTrades(out);
  }, 700);

  const handlers: FeedHandlers = {
    onStatus(s: FeedState) { if (!dropping) target.onStatus(s); },
    onTrades(trades) {
      for (const t of trades) {
        recent.push(t);
        if (recent.length > 200) recent.shift();
        if (dropping) continue;
        if (skipN > 0) { skipN--; continue; }
        if (lateOn && Math.random() < 0.3) { later(() => target.onTrades([t]), 2000 + Math.random() * 2000); continue; }
        if (shuffling) { buf.push(t); continue; }
        target.onTrades([t]);
      }
    },
  };

  return {
    handlers,
    drop(ms) {
      dropping = true;
      target.onStatus('closed');
      later(() => { target.onStatus('connecting'); }, ms - 400);
      later(() => { dropping = false; target.onStatus('open'); }, ms);
    },
    skip(n) { skipN += n; },
    duplicate(n) { target.onTrades(recent.slice(-n)); },
    shuffle(on) { shuffling = on; },
    late(on) { lateOn = on; },
    garbage() {
      const last = recent[recent.length - 1];
      if (!last) return;
      const id = (k: number) => (last.id === undefined ? {} : { id: last.id + k }); // keyless feeds stay keyless
      target.onTrades([
        { t: last.t + 86_400_000, price: last.price * 3, size: 1, ...id(10_000_000) },
        { t: last.t, price: NaN, size: 1, ...id(10_000_001) },
      ]);
    },
    close() {
      clearInterval(flushTimer);
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}
