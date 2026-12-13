import type { Candle, Kline, Stats, TfId, Trade } from './types';
import { emptyStats } from './types';
import { CandleStore } from './store';
import { SeqTracker } from './seq';
import { TF_MS, bucketStart } from './timeframes';

export interface SeriesOptions {
  /** a bucket counts as closed this long after its end (exchange settle time) */
  settleMs?: number;
  /** reject trades stamped further than this into the (server) future */
  futureToleranceMs?: number;
  /** memory bound per timeframe store */
  maxBars?: number;
}

/**
 * All data for one symbol: the single source of truth the renderer reads from.
 *
 * Design: live trades only ever touch the 1m store. Higher timeframes hold SEALED klines
 * from REST; their still-open tail buckets are DERIVED from 1m candles on read. So every
 * timeframe agrees on the live edge by construction (verified: 1h kline == aggregate of
 * its 60 x 1m klines on real Binance data).
 */
/** a first-open stretch longer than this between history and live is treated as genuinely missing */
const FIRST_OPEN_BRIDGE_MS = 5 * 60_000;

export class Series {
  readonly stores = new Map<TfId, CandleStore>();
  readonly seq = new SeqTracker();
  stats: Stats = emptyStats();
  /** serverNow = localNow + clockOffset (measured: this machine ran ~1.1s behind Binance) */
  clockOffset = 0;
  lastRecvAt = 0;
  /** smoothed gap between messages (ms), so "stale" adapts to quiet vs busy markets */
  ewmaGap = 1000;
  /** per loader: Binance seals in ~2 s, Twelve Data publishes a closed minute within ~50 s (measured) */
  settleMs: number;
  /**
   * Keyless feeds (no trade ids, e.g. Twelve Data price ticks): coverage comes from RECEIVE time,
   * never tick time (ticks are stamped with the minute start). Set when the feed reports open.
   */
  liveSince: number | null = null;
  /** how many times the feed has reported open (the first open is not a reconnect) */
  opens = 0;
  /** newest minute bucket a keyless tick has opened: older ones are "late" */
  newestBucket = -Infinity;
  /** any non-zero volume seen? Twelve Data crypto has none at all: the volume pane is then hidden */
  sawVolume = false;
  /** the feed delivers trade ids (Binance): dupes provable, corrections meaningful */
  keyed = false;
  readonly futureToleranceMs: number;
  readonly maxBars: number;

  constructor(opts: SeriesOptions = {}) {
    this.settleMs = opts.settleMs ?? 2000;
    this.futureToleranceMs = opts.futureToleranceMs ?? 5000;
    this.maxBars = opts.maxBars ?? 30_000;
  }

  store(tf: TfId): CandleStore {
    let s = this.stores.get(tf);
    if (!s) { s = new CandleStore(tf); this.stores.set(tf, s); }
    return s;
  }

  get m1(): CandleStore { return this.store('1m'); }

  serverNow(localNow: number): number { return localNow + this.clockOffset; }

  /**
   * Rules 0-7 for a batch of trades. Arrival order does not matter: the result is
   * the same for any permutation with any duplicates (see tests/convergence.test.ts).
   */
  /** mode: 'live' (socket), 'repair' (filling a detected hole), 'backfill' (initial/older history) */
  ingest(trades: readonly Trade[], localNow: number, mode: 'live' | 'repair' | 'backfill' = 'live'): number {
    const repairing = mode !== 'live';
    const lateBefore = this.stats.late, dupesBefore = this.stats.dupes;
    const sNow = this.serverNow(localNow);
    const m1 = this.m1;
    let accepted = 0;
    for (const tr of trades) {
      // rule 0: validate
      if (!Number.isFinite(tr.t) || !Number.isFinite(tr.price) || !Number.isFinite(tr.size) ||
          tr.price <= 0 || tr.size < 0 || tr.t > sNow + this.futureToleranceMs) {
        this.stats.rejected++;
        continue;
      }
      if (tr.id === undefined) {
        // rule 2: no identity -> no dedupe (on Twelve Data 58% of real ticks repeat (minute, price)).
        // A repeated size-less price cannot change H/L; arrival order gives the close.
        this.stats.unkeyed++;
        const b = bucketStart(tr.t, 60_000);
        if (mode === 'live' && this.liveSince !== null) m1.coverage.add(this.liveSince, sNow);
        if (b < this.newestBucket) { m1.applyLateTick(tr, this.stats); accepted++; continue; }
        this.newestBucket = b;
      } else {
        this.keyed = true;
        // rule 1: identity dedupe
        if (this.seq.isDup(tr.id)) { this.stats.dupes++; continue; }
        const proven = this.seq.accept(tr.id, tr.t);
        if (proven) m1.coverage.add(proven[0], proven[1]);
      }
      if (tr.size > 0) this.sawVolume = true;
      m1.applyTrade(tr, this.stats);
      accepted++;
    }
    this.stats.accepted += accepted;
    if (repairing) {
      // fetched pages overlap what we have and arrive "late" by nature: not feed faults
      this.stats.late = lateBefore;
      this.stats.dupes = dupesBefore;
    }
    if (mode === 'repair') this.stats.tradesRepaired += accepted;
    if (!repairing && trades.length) {
      if (this.lastRecvAt) this.ewmaGap = this.ewmaGap * 0.9 + Math.min(60_000, localNow - this.lastRecvAt) * 0.1;
      this.lastRecvAt = localNow;
    }
    if (this.seq.hole()) {
      if (this.seq.holeSince === null) { this.seq.holeSince = localNow; this.stats.holesFound++; }
    }
    return accepted;
  }

  /** Rule 8/9: only CLOSED klines are applied (sealed); open ones are ignored (the tail comes from trades). */
  ingestKlines(tf: TfId, klines: readonly Kline[], localNow: number, mode: 'history' | 'repair' = 'history'): { verified: number; revised: number } {
    const st = this.store(tf);
    const sNow = this.serverNow(localNow);
    // keyless feeds sample ~1 price/s: their live bars always miss some highs/lows, so a
    // REST bar that differs is not a "correction" worth a ghost, just the full picture
    const keyed = this.keyed;
    let verified = 0, revised = 0;
    for (const k of klines) {
      if (k.t + st.iv > sNow - this.settleMs) continue;
      if (!(Number.isFinite(k.o) && Number.isFinite(k.h) && Number.isFinite(k.l) && Number.isFinite(k.c))) { this.stats.rejected++; continue; }
      if (k.v > 0) this.sawVolume = true;
      const filled = mode === 'repair' && !st.coverage.covers(k.t, k.t + st.iv) && (tf === '1m' || !this.m1.coverage.covers(k.t, k.t + st.iv));
      const r = st.applySealedKline(k, keyed);
      if (filled) { const c = st.at(k.t); if (c && !c.repaired) { c.repaired = true; this.stats.barsRepaired++; } }
      if (!keyed) continue;
      if (r === 'verified') verified++;
      if (r === 'revised') revised++;
    }
    this.stats.verified += tf === '1m' ? verified : 0;
    this.stats.revised += revised;
    return { verified, revised };
  }

  /**
   * Candles for display: sealed candles of `tf` plus tail buckets derived from 1m.
   * Returned objects are copies for derived buckets and read-only views otherwise.
   */
  candles(tf: TfId, from: number, to: number): Candle[] {
    const m1 = this.m1;
    if (tf === '1m') return m1.range(from, to);
    const st = this.store(tf);
    const iv = st.iv;
    const out = st.range(from, to);
    const sealedEnd = st.last ? st.last.t + iv : -Infinity;
    const start = Math.max(bucketStart(from, iv), sealedEnd);
    if (start >= to) return out;
    let cur: Candle | null = null;
    for (const m of m1.range(start, to)) {
      const b = bucketStart(m.t, iv);
      if (!cur || cur.t !== b) {
        if (cur) out.push(cur);
        cur = { ...m, t: b, src: 'derived', sealed: false, rev: 0, prev: null };
        continue;
      }
      cur.late += m.late;
      cur.repaired ||= m.repaired;
      cur.h = Math.max(cur.h, m.h);
      cur.l = Math.min(cur.l, m.l);
      cur.c = m.c;
      cur.v += m.v;
      cur.n += m.n;
      if (m.rev) cur.rev += m.rev;
    }
    if (cur) out.push(cur);
    return out;
  }

  /** Uncovered (unknown) ranges for `tf` inside [from, to): outside both the tf store and the 1m store coverage. */
  gaps(tf: TfId, from: number, to: number, liveEdgeT: number): Array<[number, number]> {
    const m1 = this.m1;
    const st = this.store(tf);
    // provisional live coverage: [proven, liveEdgeT]. Keyed feeds prove it by ids; keyless ones only
    // since the socket last reported open (a dropout therefore stays hatched until REST fills it)
    const proven = this.keyed ? this.seq.contiguousT : (this.liveSince ?? Infinity);
    const out: Array<[number, number]> = [];
    for (const [a, b] of st.coverage.gaps(from, to)) {
      for (const [x, y] of m1.coverage.gaps(a, b)) {
        // the live edge (feed open, no hole) is provisionally covered: subtract [proven, liveEdgeT]
        if (liveEdgeT <= proven || liveEdgeT <= x || proven >= y) { out.push([x, y]); continue; }
        if (x < proven) out.push([x, proven]);
        if (y > liveEdgeT) out.push([liveEdgeT, y]);
      }
    }
    return out;
  }

  /**
   * The socket reported open. On the FIRST open, the stretch between the end of history and now
   * is not a dropout (REST simply hasn't published those minutes yet), so live coverage starts at
   * the history edge when that stretch is short. After a reconnect it starts now: the gap is real.
   */
  markLive(sNow: number): void {
    this.opens++;
    this.liveSince = sNow;
    this.anchorFirstLive(sNow);
  }

  /** Also called when history finishes loading after the socket already opened (Twelve Data, Binance). */
  anchorFirstLive(sNow: number): void {
    if (this.opens !== 1 || this.liveSince === null) return;
    // history edge = end of the last covered range that ends before the socket opened (live ticks
    // may already have added coverage after it when the socket beat the history request)
    let edge = -Infinity;
    for (const [, b] of this.m1.coverage.ranges) if (b <= this.liveSince && b > edge) edge = b;
    if (!Number.isFinite(edge) || sNow - edge > FIRST_OPEN_BRIDGE_MS) return;
    this.m1.coverage.add(edge, this.liveSince);
    this.liveSince = edge;
  }

  /** Drop everything (brief: setHistory replaces the series). */
  reset(): void {
    this.stores.clear();
    this.newestBucket = -Infinity;
    this.sawVolume = false;
  }

  /** Memory bound: called by the host with the left edge of what is on screen. */
  evict(keepFrom: number): void {
    for (const st of this.stores.values()) st.evict(this.maxBars, keepFrom);
  }

  /** Earliest time any data is loaded for tf (left boundary for lazy loading). */
  earliest(tf: TfId): number {
    const a = this.store(tf).first?.t ?? Infinity;
    return tf === '1m' ? a : Math.min(a, this.m1.first?.t ?? Infinity);
  }

  /** Open buckets for which 1m data must exist so the derived tail is complete. */
  tailStart(tf: TfId, localNow: number): number {
    return bucketStart(this.serverNow(localNow), TF_MS[tf]);
  }
}
