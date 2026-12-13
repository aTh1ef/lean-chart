// Public surface. The core (src/core) has no DOM dependency and can be used on its own.
export { createChart } from './chart';
export type { Chart, ChartOptions, ChartEvents } from './chart';
export type { Loader } from './core/sync';
export type { Trade, Kline, Candle, Stats, TfId, FeedState, Health } from './core/types';
export type { Theme } from './core/theme';
export { THEMES } from './core/theme';
export { TIMEFRAMES, TF_MS, bucketStart } from './core/timeframes';
export { Series } from './core/series';
export { Disposables } from './dom/disposables';

// Demo transports (separate from the chart; any feed works through pushTrades/setFeedStatus)
export { binanceLoader, connectBinance } from './feed/binance';
export type { FeedHandlers, LiveFeed } from './feed/binance';
export { createChaos } from './feed/chaos';
export type { Chaos } from './feed/chaos';
export { twelveDataLoader, connectTwelveData, parseTdTime } from './feed/twelvedata';
export { mockSource } from './feed/mock';
export type { Tick, Bar } from './chart';
export { normalizeTf } from './core/timeframes';
export type { TfInput } from './core/timeframes';
