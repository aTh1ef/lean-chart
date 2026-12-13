// Core data types. Plain records only: no classes with hidden state, no DOM.
// Every number is an IEEE double; times are UTC epoch milliseconds; ids are integers < 2^53.
// (Dart port: these map 1:1 to immutable data classes with `int`/`double` fields.)

export type TfId = '1m' | '5m' | '15m' | '1h' | '4h' | '1d' | '1w';

/** One executed trade from a live feed or a REST backfill. `id` is the feed's monotonic trade id, if it has one. */
export interface Trade {
  t: number;
  price: number;
  size: number;
  id?: number;
}

/** An OHLCV bar as delivered by a REST source (e.g. Binance klines). */
export interface Kline {
  t: number; // bucket start
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type CandleSource = 'rest' | 'live' | 'mixed' | 'derived';

/** Internal candle: OHLCV plus what is needed to merge out-of-order data correctly. */
export interface Candle extends Kline {
  /** trades folded in from the live/trade path (0 for a REST-only candle) */
  n: number;
  /** (time, id) of the earliest and latest trade seen in this bucket: decides `o` and `c` regardless of arrival order */
  firstT: number;
  firstId: number;
  lastT: number;
  lastId: number;
  /** true once a closed REST kline replaced this bucket: later trades for it are already included and are ignored */
  sealed: boolean;
  src: CandleSource;
  /** how many times an authoritative kline corrected what we had built live */
  rev: number;
  /** what the candle looked like before the last correction (the "revision ghost") */
  prev: Kline | null;
  /** ticks that arrived after a newer minute had already started (keyless feeds: may only widen H/L) */
  late: number;
  /** this bar filled time we had NO data for (sealed from REST after a dropout) */
  repaired: boolean;
}

export interface Stats {
  accepted: number;
  dupes: number;
  late: number;
  rejected: number;
  ignoredSealed: number;
  unkeyed: number;
  holesFound: number;
  tradesRepaired: number;
  verified: number;
  revised: number;
  /** bars sealed from REST into time the live feed had missed */
  barsRepaired: number;
}

export const emptyStats = (): Stats => ({
  accepted: 0, dupes: 0, late: 0, rejected: 0, ignoredSealed: 0, unkeyed: 0,
  holesFound: 0, tradesRepaired: 0, verified: 0, revised: 0, barsRepaired: 0,
});

export type FeedState = 'connecting' | 'open' | 'closed';
export type Health = 'loading' | 'live' | 'repairing' | 'stale' | 'reconnecting';
