import type { TfId } from './types';

const MIN = 60_000;
const DAY = 1440 * MIN;
const WEEK = 7 * DAY;
/** The Unix epoch was a Thursday; exchange weeks (Binance) start Monday 00:00 UTC, 4 days later. */
const MONDAY_OFFSET = 4 * DAY;

export const TF_MS: Readonly<Record<TfId, number>> = {
  '1m': MIN, '5m': 5 * MIN, '15m': 15 * MIN, '1h': 60 * MIN, '4h': 240 * MIN, '1d': DAY, '1w': WEEK,
};

export const TIMEFRAMES = Object.keys(TF_MS) as TfId[];

/**
 * Start of the bucket containing `t`. Buckets are UTC-aligned (matches Binance for 1m..1d);
 * weeks are Monday-aligned. Only labels are shown in local time; bucket boundaries never move with DST.
 */
export function bucketStart(t: number, iv: number): number {
  if (iv === WEEK) return Math.floor((t - MONDAY_OFFSET) / WEEK) * WEEK + MONDAY_OFFSET;
  return Math.floor(t / iv) * iv;
}

/** Accepts the brief's / Twelve Data's names too: '1min', '5min', '15min', '1h', '4h', '1day', '1week'. */
export type TfInput = TfId | '1min' | '5min' | '15min' | '30min' | '60min' | '1hour' | '4hour' | '1day' | '1week';
const ALIAS: Record<string, TfId> = { '1min': '1m', '5min': '5m', '15min': '15m', '60min': '1h', '1hour': '1h', '4hour': '4h', '1day': '1d', '1week': '1w' };
export function normalizeTf(tf: string): TfId {
  const id = (ALIAS[tf] ?? tf) as TfId;
  if (!(id in TF_MS)) throw new Error(`unknown timeframe "${tf}"`);
  return id;
}
