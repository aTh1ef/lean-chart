import type { Kline, TfId, Trade } from '../core/types';
import type { Loader } from '../core/sync';
import type { FeedHandlers, LiveFeed } from './binance';

/**
 * Twelve Data adapter (transport, not core). Talks to OUR proxy (server/dev.mjs), which holds the
 * API key: the browser never sees it. The proxy speaks Twelve Data's own WS protocol, so pointing
 * `wsUrl` at wss://ws.twelvedata.com/v1/quotes/price?apikey=... also works (and exposes the key).
 *
 * Measured on BTC/USD (13 Dec 2026): ~0.9 events/s, `timestamp` truncated to the minute, no volume
 * on the stream or REST, closed 1m bars published within ~50 s.
 */
const TD_INTERVAL: Record<TfId, string> = { '1m': '1min', '5m': '5min', '15m': '15min', '1h': '1h', '4h': '4h', '1d': '1day', '1w': '1week' };

/** "2026-12-13 12:51:00" or "2026-12-13" (UTC, because the proxy forces timezone=UTC). Never `new Date(s)`: local time. */
export const parseTdTime = (s: string): number => Date.parse(s.length === 10 ? `${s}T00:00:00Z` : `${s.replace(' ', 'T')}Z`);
const fmtTd = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');

interface TdBar { datetime: string; open: string; high: string; low: string; close: string; volume?: string }

export function twelveDataLoader(symbol: string, base = '/td'): Loader {
  return {
    settleMs: 65_000,
    // 5m/15m/1h are derived from 1m: zero extra credits and they always agree with the live edge
    nativeTfs: ['1m', '4h', '1d', '1w'],
    sealEveryMs: 120_000,
    async klines(tf, q, signal) {
      const p = new URLSearchParams({ symbol, interval: TD_INTERVAL[tf] });
      // first 1m load: 5000 bars (~3.5 days) so derived 1h has depth; one credit either way
      p.set('outputsize', String(tf === '1m' && q.startTime === undefined && q.endTime === undefined ? 5000 : q.limit));
      if (q.startTime !== undefined) p.set('start_date', fmtTd(q.startTime));
      if (q.endTime !== undefined) p.set('end_date', fmtTd(q.endTime));
      const r = await fetch(`${base}/time_series?${p}`, { signal: signal as AbortSignal });
      const j = await r.json() as { status: string; message?: string; code?: number; values?: TdBar[] };
      if (j.status !== 'ok') {
        // "no data" for a range is an empty answer, not an error
        if (/no data/i.test(j.message ?? '')) return [];
        throw new Error(`Twelve Data ${r.status}: ${j.message ?? 'error'}`);
      }
      return (j.values ?? []).map((b): Kline => ({
        t: parseTdTime(b.datetime), o: +b.open, h: +b.high, l: +b.low, c: +b.close,
        v: b.volume === undefined ? 0 : +b.volume, // BTC/USD: no volume field at all
      })).sort((a, b) => a.t - b.t);
    },
  };
}

/** Live price stream: subscribe, heartbeat every 10 s, reconnect with backoff 1, 2, 4 ... 30 s. */
export function connectTwelveData(symbol: string, h: FeedHandlers, wsUrl?: string): LiveFeed {
  const url = wsUrl ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/td/ws`;
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hb: ReturnType<typeof setInterval> | null = null;

  function open(): void {
    timer = null;
    h.onStatus('connecting');
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      sock.send(JSON.stringify({ action: 'subscribe', params: { symbols: symbol } }));
      hb = setInterval(() => sock.readyState === 1 && sock.send(JSON.stringify({ action: 'heartbeat' })), 10_000);
    };
    sock.onmessage = m => {
      let d: { event?: string; status?: string; symbol?: string; timestamp?: number; price?: number };
      try { d = JSON.parse(m.data as string); } catch { return; }
      if (d.event === 'subscribe-status' && d.status === 'ok') { attempt = 0; h.onStatus('open'); }
      else if (d.event === 'price' && d.symbol === symbol) {
        const tr: Trade = { t: Number(d.timestamp) * 1000, price: Number(d.price), size: 0 }; // no id, no size
        h.onTrades([tr]);
      }
    };
    sock.onclose = () => {
      if (hb) { clearInterval(hb); hb = null; }
      if (ws !== sock) return;
      ws = null;
      if (closed) return;
      h.onStatus('closed');
      const delay = Math.min(30_000, 1000 * 2 ** attempt++);
      timer = setTimeout(open, delay);
    };
    sock.onerror = () => sock.close();
  }

  open();
  return {
    kill() { ws?.close(); },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (hb) clearInterval(hb);
      const s = ws; ws = null; s?.close();
    },
  };
}
