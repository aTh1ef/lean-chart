import type { FeedState, Kline, TfId, Trade } from '../core/types';
import type { CancelSignal, Loader } from '../core/sync';

/**
 * Binance adapter (demo transport, not part of the core). Uses the market-data-only hosts
 * (data-api.binance.vision / data-stream.binance.vision): no key, CORS `*`, verified reachable.
 * Live stream is @aggTrade so live ids and REST /aggTrades?fromId= ids share one id space.
 */
const REST = 'https://data-api.binance.vision/api/v3';
const WS = 'wss://data-stream.binance.vision/ws';

const toTrade = (a: { a: number; p: string; q: string; T: number }): Trade => ({ t: a.T, price: +a.p, size: +a.q, id: a.a });
const toKline = (k: (string | number)[]): Kline => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] });

async function get<T>(url: string, signal: CancelSignal): Promise<T> {
  // the chart hands loaders a real AbortSignal in the browser; core only promises the structural type
  const r = await fetch(url, { signal: signal as AbortSignal });
  if (!r.ok) throw new Error(`Binance ${r.status} for ${url.replace(REST, '')}`);
  return r.json() as Promise<T>;
}

export function binanceLoader(symbol: string): Loader {
  const sym = symbol.toUpperCase();
  return {
    serverTime: async signal => (await get<{ serverTime: number }>(`${REST}/time`, signal)).serverTime,
    async klines(tf: TfId, q, signal) {
      const p = new URLSearchParams({ symbol: sym, interval: tf, limit: String(q.limit) });
      if (q.startTime !== undefined) p.set('startTime', String(q.startTime));
      if (q.endTime !== undefined) p.set('endTime', String(q.endTime));
      return (await get<(string | number)[][]>(`${REST}/klines?${p}`, signal)).map(toKline);
    },
    async trades(q, signal) {
      const p = new URLSearchParams({ symbol: sym, limit: String(q.limit) });
      if (q.fromId !== undefined) p.set('fromId', String(q.fromId));
      else if (q.startTime !== undefined) p.set('startTime', String(q.startTime));
      return (await get<{ a: number; p: string; q: string; T: number }[]>(`${REST}/aggTrades?${p}`, signal)).map(toTrade);
    },
  };
}

export interface FeedHandlers {
  onTrades(trades: Trade[]): void;
  onStatus(state: FeedState): void;
}

export interface LiveFeed {
  /** drop the socket as if the network failed (it reconnects by itself) */
  kill(): void;
  close(): void;
}

/** Live trades with automatic reconnect (exponential backoff 1s -> 30s with jitter, reset on success). */
export function connectBinance(symbol: string, h: FeedHandlers): LiveFeed {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onOnline = () => { if (!ws && !closed) { if (timer) clearTimeout(timer); open(); } };

  function open(): void {
    timer = null;
    h.onStatus('connecting');
    const sock = new WebSocket(`${WS}/${symbol.toLowerCase()}@aggTrade`);
    ws = sock;
    sock.onopen = () => { attempt = 0; h.onStatus('open'); };
    sock.onmessage = m => {
      const d = JSON.parse(m.data as string);
      if (d.e === 'aggTrade') h.onTrades([toTrade(d)]);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      if (closed) return;
      h.onStatus('closed');
      const delay = Math.min(30_000, 1000 * 2 ** attempt++) * (0.7 + Math.random() * 0.6);
      timer = setTimeout(open, delay);
    };
    sock.onerror = () => sock.close();
  }

  addEventListener('online', onOnline);
  open();
  return {
    kill() { ws?.close(); },
    close() {
      closed = true;
      removeEventListener('online', onOnline);
      if (timer) clearTimeout(timer);
      const s = ws; ws = null; s?.close();
    },
  };
}
