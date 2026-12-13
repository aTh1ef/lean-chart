/**
 * Sequence tracker for feeds with monotonic trade ids (Binance aggTrade `a`).
 *
 * Dedupe by identity, never by content: two real trades can share (time, price, size)
 * (measured on BTCUSDT: ~1.8% of trades). And because ids are contiguous, a missing id
 * is PROOF a trade was missed, which is how we detect and repair silent gaps.
 *
 *   contiguousId  every id <= this has been applied
 *   pending       ids above it that arrived early (out of order or after a hole); id -> trade time
 */
export class SeqTracker {
  contiguousId: number | null = null;
  /** time of the trade at contiguousId: the data is proven complete up to here */
  contiguousT = -Infinity;
  pending = new Map<number, number>();
  /** when the current hole was first seen (local ms), for "give it a moment before repairing" */
  holeSince: number | null = null;

  get anchored(): boolean {
    return this.contiguousId !== null;
  }

  isDup(id: number): boolean {
    return (this.contiguousId !== null && id <= this.contiguousId) || this.pending.has(id);
  }

  /** Record an accepted id. Returns [fromT, toT] newly proven complete, or null. */
  accept(id: number, t: number): [number, number] | null {
    this.pending.set(id, t);
    return this.advance();
  }

  /** Start tracking: everything before `firstId` is accounted for, and the data is complete from `fromT`. */
  anchor(firstId: number, fromT: number): [number, number] | null {
    return this.forgive(firstId - 1, fromT);
  }

  /** Give up on ids <= uptoId (they were covered another way, e.g. by sealed klines). */
  forgive(uptoId: number, fromT: number): [number, number] | null {
    if (this.contiguousId === null || uptoId > this.contiguousId) {
      this.contiguousId = uptoId;
      this.contiguousT = fromT;
    }
    for (const id of this.pending.keys()) if (id <= uptoId) this.pending.delete(id);
    return this.advance();
  }

  private advance(): [number, number] | null {
    if (this.contiguousId === null) return null;
    const from = this.contiguousT;
    let c = this.contiguousId;
    let t = this.contiguousT;
    while (this.pending.has(c + 1)) {
      c++;
      t = Math.max(t, this.pending.get(c)!);
      this.pending.delete(c);
    }
    this.contiguousId = c;
    this.contiguousT = t;
    if (this.pending.size === 0) this.holeSince = null;
    return t > from ? [from, t] : null;
  }

  /** The current id hole, if any: ids [fromId, toId] are missing. */
  hole(): { fromId: number; toId: number; toT: number } | null {
    if (this.contiguousId === null || this.pending.size === 0) return null;
    let minId = Infinity;
    for (const id of this.pending.keys()) if (id < minId) minId = id;
    return { fromId: this.contiguousId + 1, toId: minId - 1, toT: this.pending.get(minId)! };
  }
}
