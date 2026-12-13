/**
 * A set of half-open time ranges [from, to) where the data is KNOWN to be complete.
 * This is what separates "no trades happened" (inside coverage, draw nothing) from
 * "we don't know what happened" (outside coverage, hatch it). Kept sorted and disjoint.
 */
export class RangeSet {
  ranges: Array<[number, number]> = [];

  add(from: number, to: number): void {
    if (!(to > from)) return;
    const out: Array<[number, number]> = [];
    let a = from, b = to, placed = false;
    for (const [x, y] of this.ranges) {
      if (y < a) out.push([x, y]);
      else if (x > b) {
        if (!placed) { out.push([a, b]); placed = true; }
        out.push([x, y]);
      } else { a = Math.min(a, x); b = Math.max(b, y); }
    }
    if (!placed) out.push([a, b]);
    this.ranges = out;
  }

  /** Uncovered parts of [from, to). */
  gaps(from: number, to: number): Array<[number, number]> {
    const g: Array<[number, number]> = [];
    let cur = from;
    for (const [x, y] of this.ranges) {
      if (y <= cur) continue;
      if (x >= to) break;
      if (x > cur) g.push([cur, Math.min(x, to)]);
      cur = Math.max(cur, y);
      if (cur >= to) break;
    }
    if (cur < to) g.push([cur, to]);
    return g;
  }

  covers(from: number, to: number): boolean {
    return this.gaps(from, to).length === 0;
  }

  get min(): number {
    return this.ranges.length ? this.ranges[0][0] : Infinity;
  }

  get max(): number {
    return this.ranges.length ? this.ranges[this.ranges.length - 1][1] : -Infinity;
  }

  dropBefore(t: number): void {
    this.ranges = this.ranges.filter(r => r[1] > t).map(r => [Math.max(r[0], t), r[1]] as [number, number]);
  }
}
