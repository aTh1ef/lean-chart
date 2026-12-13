/**
 * Every listener, observer, timer, animation frame and abort controller the chart creates is
 * registered here. destroy() = dispose(): nothing is left behind. `Disposables.live` counts all
 * registrations across instances; `Disposables.lasting` excludes one-shot frames/timeouts (which come and
 * go on their own) so a test harness can assert it returns exactly to its baseline.
 */
export class Disposables {
  static live = 0;
  static transient = 0;
  static get lasting(): number { return Disposables.live - Disposables.transient; }
  private items = new Map<() => void, boolean>();

  add(fn: () => void, transient = false): () => void {
    this.items.set(fn, transient);
    Disposables.live++;
    if (transient) Disposables.transient++;
    return () => {
      if (this.items.delete(fn)) {
        Disposables.live--;
        if (transient) Disposables.transient--;
        fn();
      }
    };
  }

  listen<K extends string>(target: EventTarget, type: K, fn: (e: any) => void, opts?: AddEventListenerOptions): () => void {
    target.addEventListener(type, fn, opts);
    return this.add(() => target.removeEventListener(type, fn, opts));
  }

  timeout(fn: () => void, ms: number): () => void {
    let remove: () => void = () => {};
    const id = setTimeout(() => { remove(); fn(); }, ms);
    remove = this.add(() => clearTimeout(id), true);
    return remove;
  }

  interval(fn: () => void, ms: number): () => void {
    const id = setInterval(fn, ms);
    return this.add(() => clearInterval(id));
  }

  frame(fn: () => void): () => void {
    let remove: () => void = () => {};
    const id = requestAnimationFrame(() => { remove(); fn(); });
    remove = this.add(() => cancelAnimationFrame(id), true);
    return remove;
  }

  get size(): number {
    return this.items.size;
  }

  dispose(): void {
    for (const [fn, transient] of [...this.items]) {
      this.items.delete(fn);
      Disposables.live--;
      if (transient) Disposables.transient--;
      try { fn(); } catch { /* keep disposing */ }
    }
  }
}
