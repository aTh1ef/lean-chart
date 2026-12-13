import type { Kline, TfId, Trade } from './types';
import type { Series } from './series';
import { TF_MS, bucketStart } from './timeframes';

/**
 * How the chart gets data it does not have. The host app supplies this; the chart never
 * fetches on its own, so it works with any backend, auth scheme or transport.
 */
export interface Loader {
  serverTime?(signal: CancelSignal): Promise<number>;
  klines(tf: TfId, q: { startTime?: number; endTime?: number; limit: number }, signal: CancelSignal): Promise<Kline[]>;
  /** id-addressable trades: enables exact gap repair. Optional: without it, gaps are repaired at kline resolution. */
  trades?(q: { fromId?: number; startTime?: number; limit: number }, signal: CancelSignal): Promise<Trade[]>;
  /** how long after a bucket ends the source publishes it as final (default 2 s) */
  settleMs?: number;
  /**
   * Timeframes worth a native request. Others are derived from 1m on read (0 credits, and every
   * timeframe agrees on the live edge by construction). Omit = all native.
   */
  nativeTfs?: readonly TfId[];
  /** keyless sources: seal live-built minutes from REST this often (credits!). Default 120 s. */
  sealEveryMs?: number;
}

/** Structural cancel token: a browser AbortSignal satisfies it, and so does a Dart CancelToken wrapper. No DOM types in core. */
export interface CancelSignal { readonly aborted: boolean; }

const MIN = 60_000;
const PAGE = 1000;
const MAX_REPAIR_PAGES = 20;

/**
 * Orchestrates loads and repairs against a Loader. Pure logic + promises: no DOM, no timers.
 * The host calls `tick()` once a second; at most one request chain runs at a time per concern.
 */
export class Sync {
  private loadingTf = new Set<TfId>();
  private repairing = false;
  private verifying = false;
  private loadingOlder = false;
  private olderExhausted = new Set<TfId>();
  private olderAt = 0;
  private backfilling = false;
  private lastBackfill = 0;
  lastError: unknown = null;

  constructor(
    private series: Series,
    private loader: Loader,
    private signal: CancelSignal,
    private now: () => number,
    private onChange: () => void,
  ) {}

  async syncClock(): Promise<void> {
    if (!this.loader.serverTime) return;
    const t0 = this.now();
    const st = await this.loader.serverTime(this.signal);
    const t1 = this.now();
    this.series.clockOffset = st - (t0 + t1) / 2;
  }

  /** History for a timeframe + the 1m data its open bucket is derived from + the open minute's trades. */
  async loadTimeframe(tf: TfId): Promise<void> {
    if (this.loadingTf.has(tf)) return;
    this.loadingTf.add(tf);
    try {
      const s = this.series;
      const native = !this.loader.nativeTfs || this.loader.nativeTfs.includes(tf);
      if (native && !s.store(tf).last) {
        s.ingestKlines(tf, await this.loader.klines(tf, { limit: PAGE }, this.signal), this.now());
      }
      if (!native && !s.m1.last) {
        s.ingestKlines('1m', await this.loader.klines('1m', { limit: PAGE }, this.signal), this.now());
      }
      // 1m coverage of the open bucket (derived tail). Page forward from the bucket start.
      const sNow = s.serverNow(this.now());
      let from = tf === '1m' ? sNow - PAGE * MIN : bucketStart(sNow, TF_MS[tf]);
      const have = s.m1.last?.sealed ? s.m1.last.t + MIN : s.m1.last ? s.m1.last.t : -Infinity;
      from = Math.max(from, have); // history is contiguous up to `have`: only fetch what is missing
      for (let i = 0; i < 12 && from < bucketStart(sNow - s.settleMs, MIN); i++) {
        const ks = await this.loader.klines('1m', { startTime: from, limit: PAGE }, this.signal);
        s.ingestKlines('1m', ks, this.now());
        if (ks.length < PAGE) break;
        from = ks[ks.length - 1].t + MIN;
      }
      if (!s.seq.anchored) await this.anchorOpenMinute();
      this.onChange();
    } finally {
      this.loadingTf.delete(tf);
    }
  }

  /** Fill the still-open minute from trades and start id tracking there. */
  private async anchorOpenMinute(): Promise<void> {
    const s = this.series;
    if (!this.loader.trades) return;
    const minuteStart = bucketStart(s.serverNow(this.now()), MIN);
    let page = await this.loader.trades({ startTime: minuteStart, limit: PAGE }, this.signal);
    if (!page.length) {
      // quiet market: anchor right after the latest trade; nothing traded since minuteStart
      const latest = await this.loader.trades({ limit: 1 }, this.signal);
      if (latest.length && latest[0].id !== undefined) s.seq.anchor(latest[0].id + 1, minuteStart);
      return;
    }
    s.seq.anchor(page[0].id!, minuteStart);
    for (let i = 0; i < MAX_REPAIR_PAGES && page.length; i++) {
      s.ingest(page, this.now(), 'backfill');
      if (page.length < PAGE) break;
      page = await this.loader.trades({ fromId: page[page.length - 1].id! + 1, limit: PAGE }, this.signal);
    }
  }

  /** Called every second by the host. */
  tick(): void {
    if (this.loader.trades) {
      void this.repairHole().catch(e => this.fail(e));
      void this.verifyClosedMinutes().catch(e => this.fail(e)); // 1 request/min: only for free, keyed sources
    } else if (this.series.m1.last && this.now() - this.lastBackfill > (this.loader.sealEveryMs ?? 120_000)) {
      void this.backfill().catch(e => this.fail(e)); // keyless: seal live minutes now and then (1 credit)
    }
  }

  /**
   * Keyless sources cannot prove a hole, so after every reconnect (and periodically) fetch the
   * closed 1m bars since the last sealed one. Bars landing in time we had no data for are marked
   * repaired. One request; the proxy caches and rate-limits it.
   */
  async backfill(): Promise<void> {
    if (this.backfilling || this.loader.trades) return;
    this.backfilling = true;
    try {
      const s = this.series;
      const sNow = s.serverNow(this.now());
      let lastSealed = -Infinity;
      for (let i = s.m1.candles.length - 1; i >= 0; i--) if (s.m1.candles[i].sealed) { lastSealed = s.m1.candles[i].t; break; }
      const from = Math.max(lastSealed + MIN, sNow - PAGE * MIN);
      if (from >= bucketStart(sNow - s.settleMs, MIN)) return; // nothing settled yet: costs nothing
      this.lastBackfill = this.now();
      const ks = await this.loader.klines('1m', { startTime: from, limit: PAGE }, this.signal);
      s.ingestKlines('1m', ks, this.now(), 'repair');
      this.onChange();
    } finally {
      this.backfilling = false;
    }
  }

  /** Rule 7/10/12: a missing id range for >1.5s is proven data loss -> fetch exactly those trades. */
  private async repairHole(): Promise<void> {
    const s = this.series;
    const hole = s.seq.hole();
    if (!hole || this.repairing || !this.loader.trades) return;
    if (s.seq.holeSince === null || this.now() - s.seq.holeSince < 1500) return;
    this.repairing = true;
    try {
      let fromId = hole.fromId;
      for (let i = 0; i < MAX_REPAIR_PAGES; i++) {
        const page = await this.loader.trades({ fromId, limit: PAGE }, this.signal);
        if (!page.length) break;
        s.ingest(page, this.now(), 'repair');
        this.onChange();
        const lastId = page[page.length - 1].id!;
        if (lastId >= hole.toId || page.length < PAGE) return;
        fromId = lastId + 1;
      }
      // Too large to replay trade-by-trade: seal closed minutes from klines, re-anchor on the open minute.
      const startT = bucketStart(s.seq.contiguousT, MIN);
      const ks = await this.loader.klines('1m', { startTime: startT, limit: PAGE }, this.signal);
      s.ingestKlines('1m', ks, this.now());
      s.seq.forgive(hole.toId, s.seq.contiguousT);
      s.seq.contiguousT = Math.max(s.seq.contiguousT, bucketStart(s.serverNow(this.now()), MIN));
      this.onChange();
    } finally {
      this.repairing = false;
    }
  }

  /** Each closed live-built minute is checked against the exchange's own kline: verified or revised (with ghost). */
  private async verifyClosedMinutes(): Promise<void> {
    if (this.verifying) return;
    const s = this.series;
    const sNow = s.serverNow(this.now());
    const cutoff = sNow - s.settleMs - 1000;
    const todo = s.m1.candles.filter(c => !c.sealed && c.n > 0 && c.t + MIN <= cutoff);
    if (!todo.length) return;
    this.verifying = true;
    try {
      const ks = await this.loader.klines('1m', { startTime: todo[0].t, limit: Math.min(PAGE, todo.length + 2) }, this.signal);
      s.ingestKlines('1m', ks, this.now());
      this.onChange();
    } finally {
      this.verifying = false;
    }
  }

  /** Lazy history when the user pans left past what is loaded. */
  async loadOlder(tf: TfId, before: number): Promise<void> {
    if (this.loadingOlder || this.olderExhausted.has(tf) || this.now() - this.olderAt < (this.loader.trades ? 0 : 10_000)) return;
    const native = !this.loader.nativeTfs || this.loader.nativeTfs.includes(tf);
    if (!native) tf = '1m';
    this.loadingOlder = true;
    this.olderAt = this.now();
    try {
      const ks = await this.loader.klines(tf, { endTime: before - 1, limit: 500 }, this.signal);
      if (ks.length === 0) this.olderExhausted.add(tf);
      this.series.ingestKlines(tf, ks, this.now());
      this.onChange();
    } catch (e) {
      this.fail(e);
    } finally {
      this.loadingOlder = false;
    }
  }

  get busy(): boolean {
    return this.repairing || this.loadingTf.size > 0;
  }

  private fail(e: unknown): void {
    if (this.signal.aborted) return;
    this.lastError = e;
  }
}
