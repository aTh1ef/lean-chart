import type { Candle, FeedState, Health, Kline, Stats, TfId, Trade } from './core/types';
import type { Loader } from './core/sync';
import type { Theme } from './core/theme';
import type { PriceRange, ViewState } from './core/view';
import { Series } from './core/series';
import { Sync } from './core/sync';
import { THEMES } from './core/theme';
import { TF_MS, bucketStart, normalizeTf, type TfInput } from './core/timeframes';
import { autoFit, followLive, initialView, pan, pOf, switchTimeframe, tOf, zoomAt } from './core/view';
import { buildMain, buildOverlay, candleAt, computeLayout } from './core/scene';
import { createFormatters } from './core/format';
import { createGesture, onPointer, onTimer, onWheel, type Action } from './core/gesture';
import { paint, createMeasurer } from './render/canvas2d';
import { Disposables } from './dom/disposables';

export interface ChartOptions {
  /** where missing data comes from; omit to drive the chart purely by setHistory/pushTrades */
  loader?: Loader;
  timeframe?: TfInput;
  theme?: 'dark' | 'light' | Theme;
  priceDecimals?: number;
  /** shown in the health badge, e.g. "BTCUSDT" */
  label?: string;
  timeZone?: string;
  /** 'pan-y' (default) lets vertical swipes scroll the host page; 'capture' takes all touch input */
  touchMode?: 'pan-y' | 'capture';
}

export interface ChartEvents {
  crosshair: { t: number; price: number; candle: Candle | null } | null;
  health: Health;
  stats: Stats;
  measure: { from: number; to: number; change: number; pct: number } | null;
  error: unknown;
}

/** A live tick: price at time t (ms). size/id optional; give id when the feed has one (enables exact dedupe). */
export type Tick = { t: number; price: number; size?: number; id?: number };
/** A bar update; v optional. Closed bars are sealed, the open bar is upserted. */
export type Bar = { t: number; o: number; h: number; l: number; c: number; v?: number };

export interface Chart {
  /** '1m' | '5m' | ... or the brief's '1min' | '5min' | '1day' ...; keeps the right edge anchored */
  setTimeframe(tf: TfInput): void;
  /** Replace the series with 1m bars (or bars of tf). Closed bars are sealed, an open last bar is upserted. */
  setHistory(bars: readonly Bar[], tf?: TfInput): void;
  /** Live update: a tick or a 1m bar. Safe for duplicates and out-of-order input. */
  pushUpdate(update: Tick | Bar | ReadonlyArray<Tick | Bar>): void;
  /** @deprecated alias of pushUpdate for ticks */
  pushTrades(trades: Trade | readonly Trade[]): void;
  /** remove the pinned measure */
  clearMeasure(): void;
  setFeedStatus(state: FeedState): void;
  scrollToLive(): void;
  getVisibleRange(): { from: number; to: number };
  getStats(): Stats;
  getHealth(): Health;
  applyOptions(o: Pick<ChartOptions, 'theme'>): void;
  /** re-read the container size, or force one (px) */
  resize(width?: number, height?: number): void;
  on<K extends keyof ChartEvents>(evt: K, cb: (v: ChartEvents[K]) => void): () => void;
  destroy(): void;
  readonly destroyed: boolean;
}

const ZOOM_KEYS: Record<string, number> = { '+': 0.8, '=': 0.8, '-': 1.25, _: 1.25 };

export function createChart(container: HTMLElement, opts: ChartOptions = {}): Chart {
  const d = new Disposables();
  const series = new Series();
  if (opts.loader?.settleMs !== undefined) series.settleMs = opts.loader.settleMs;
  let tf: TfId = normalizeTf(opts.timeframe ?? '1m');
  let theme: Theme = typeof opts.theme === 'object' ? opts.theme : THEMES[opts.theme ?? 'dark'];
  const fmt = createFormatters(opts.priceDecimals ?? 2, opts.timeZone);
  const label = opts.label ?? '';
  let destroyed = false;

  // --- DOM shell (the only DOM the chart creates) ---
  const root = document.createElement('div');
  root.tabIndex = 0;
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', `${label} price chart`);
  Object.assign(root.style, {
    position: 'relative', width: '100%', height: '100%', overflow: 'hidden', outline: 'none',
    touchAction: opts.touchMode === 'capture' ? 'none' : 'pan-y', userSelect: 'none',
    webkitUserSelect: 'none', webkitTouchCallout: 'none', webkitTapHighlightColor: 'transparent',
  } as Partial<CSSStyleDeclaration>);
  const mk = () => {
    const c = document.createElement('canvas');
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0' });
    root.appendChild(c);
    return c;
  };
  const mainCanvas = mk();
  const overCanvas = mk();
  const live = document.createElement('div'); // screen-reader summary, throttled
  Object.assign(live.style, { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)' });
  live.setAttribute('aria-live', 'polite');
  root.appendChild(live);
  container.appendChild(root);
  d.add(() => root.remove());
  const mctx = mainCanvas.getContext('2d')!;
  const octx = overCanvas.getContext('2d')!;
  const measureText = createMeasurer(mctx);

  // --- state ---
  let w = 0, h = 0, dpr = 1;
  let feed: FeedState = opts.loader ? 'connecting' : 'open';
  let loading = !!opts.loader;
  let view: ViewState = initialView(TF_MS[tf], Date.now());
  let price: PriceRange | null = null;
  let axisW = 64;
  let crosshair: { x: number; y: number } | null = null;
  // pinned measure: stays after release (TradingView's disappears on the next click); if its end is
  // on the live bar it follows the live price
  let measure: { t1: number; p1: number; t2: number; p2: number; live?: boolean; pinned?: boolean } | null = null;
  let frameCandles: Candle[] = [];
  let dirtyMain = true, dirtyOverlay = true, frameQueued = false;
  let health: Health = 'loading';
  let rate = 0, rateCount = 0;
  const gesture = createGesture();
  const listeners: { [K in keyof ChartEvents]?: Set<(v: any) => void> } = {};
  const emit = <K extends keyof ChartEvents>(k: K, v: ChartEvents[K]) => listeners[k]?.forEach(cb => cb(v));

  const ac = new AbortController();
  d.add(() => ac.abort());
  const sync = opts.loader ? new Sync(series, opts.loader, ac.signal, () => Date.now(), () => invalidate()) : null;

  const now = () => series.serverNow(Date.now());
  const layout = () => computeLayout(w, h, axisW, series.sawVolume);
  const priceGeom = () => { const L = layout(); return { top: 8, h: L.plotH - L.volH - 12 }; };

  function invalidate(overlayOnly = false): void {
    if (destroyed) return;
    if (!overlayOnly) dirtyMain = true;
    dirtyOverlay = true;
    if (!frameQueued) { frameQueued = true; d.frame(frame); }
  }

  function liveEdgeT(): number {
    if (feed === 'open' && !series.seq.hole() && health !== 'stale') return now();
    return series.keyed ? series.seq.contiguousT : series.m1.coverage.max;
  }

  /** emit 'health' only when it changes (it was missed after the initial load, and doubled on drops) */
  function updateHealth(): void {
    const h = computeHealth();
    if (h !== health) { health = h; emit('health', h); }
  }

  function computeHealth(): Health {
    if (loading) return 'loading';
    if (feed !== 'open') return series.opens === 0 ? 'loading' : 'reconnecting'; // first connect is not a reconnect
    if (series.seq.hole()) return 'repairing';
    const staleMs = Math.max(5000, series.ewmaGap * 10);
    if (series.lastRecvAt && Date.now() - series.lastRecvAt > staleMs) return 'stale';
    return 'live';
  }

  function frame(): void {
    frameQueued = false;
    if (destroyed || w === 0 || h === 0) return;
    const L = layout();
    const iv = TF_MS[tf];
    const sNow = now();
    if (dirtyMain) {
      followLive(view, sNow, iv);
      const left = tOf(view, L.plotW, 0);
      frameCandles = series.candles(tf, bucketStart(left, iv) - iv, view.rightT);
      const visible = frameCandles.filter(c => c.t + iv > left && c.t < view.rightT);
      price = autoFit(price, visible) ?? price ?? { min: 0, max: 1 };
      // price axis width: grow immediately, never shrink while running (no layout jumps at 99,999 -> 100,000)
      const need = Math.ceil(measureText(fmt.price(price.max * 1.5), theme.fontBold)) + 16;
      if (need > axisW) { axisW = need; return invalidate(); }
      const earliest = series.earliest(tf);
      const known = Math.min(series.store(tf).coverage.min, series.m1.coverage.min);
      const gaps = series.gaps(tf, Math.max(left, known), Math.min(view.rightT, liveEdgeT()), liveEdgeT());
      const last = series.m1.last;
      const cmds = buildMain({
        layout: L, view, iv, price, candles: frameCandles, gaps, lastPrice: last ? last.c : null,
        health, stats: series.stats, rate, theme, fmt, measure: measureText, label, keyed: series.keyed,
      });
      paint(mctx, cmds, dpr, false);
      dirtyMain = false;
      if (sync && left < earliest && !loading) void sync.loadOlder(tf, earliest);
    }
    if (dirtyOverlay && price) {
      if (measure?.live && series.m1.last) { measure.t2 = Math.max(measure.t2, series.m1.last.t + iv / 2); measure.p2 = series.m1.last.c; }
      const cmds = buildOverlay({ layout: L, view, iv, price, candles: frameCandles, crosshair, measure, theme, fmt, measureText });
      paint(octx, cmds, dpr, true);
      dirtyOverlay = false;
    }
  }

  // --- sizing (synchronous redraw in the observer callback: no blank frame on resize) ---
  function resize(): void {
    const r = root.getBoundingClientRect();
    const nd = Math.min(window.devicePixelRatio || 1, 3);
    if (r.width === w && r.height === h && nd === dpr) return;
    w = Math.max(0, Math.floor(r.width)); h = Math.max(0, Math.floor(r.height)); dpr = nd;
    for (const c of [mainCanvas, overCanvas]) {
      c.width = Math.max(1, Math.round(w * dpr)); c.height = Math.max(1, Math.round(h * dpr));
      c.style.width = w + 'px'; c.style.height = h + 'px';
    }
    dirtyMain = dirtyOverlay = true;
    frame();
  }
  const ro = new ResizeObserver(() => resize());
  ro.observe(root);
  d.add(() => ro.disconnect());
  const watchDpr = () => {
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const off = d.listen(mq, 'change', () => { off(); resize(); watchDpr(); });
  };
  watchDpr();

  // --- input: DOM events -> pure gesture machine -> actions ---
  const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
    const r = root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  let longPressTimer: (() => void) | null = null;

  function apply(actions: Action[]): void {
    const L = layout();
    const iv = TF_MS[tf];
    const g = priceGeom();
    for (const a of actions) {
      switch (a.type) {
        case 'pan': {
          const liveRight = bucketStart(now(), iv) + iv + view.rightPadBars * iv;
          pan(view, a.dx, liveRight);
          invalidate();
          break;
        }
        case 'zoom': zoomAt(view, L.plotW, a.x, a.factor, iv); invalidate(); break;
        case 'crosshair': {
          crosshair = { x: a.x, y: a.y };
          invalidate(true);
          if (price) {
            const t = tOf(view, L.plotW, a.x);
            emit('crosshair', { t, price: pOf(price, g.top, g.h, a.y), candle: candleAt(frameCandles, t, iv) ?? null });
          }
          break;
        }
        case 'crosshairOff': crosshair = null; invalidate(true); emit('crosshair', null); break;
        case 'measureStart':
        case 'measureMove': {
          if (!price) break;
          const t = tOf(view, L.plotW, a.x), p = pOf(price, g.top, g.h, a.y);
          measure = a.type === 'measureStart' || !measure ? { t1: t, p1: p, t2: t, p2: p } : { ...measure, t2: t, p2: p };
          crosshair = null;
          invalidate(true);
          break;
        }
        case 'measureEnd':
          if (measure) {
            const lastT = series.m1.last?.t ?? -Infinity;
            measure.pinned = true;
            measure.live = Math.max(measure.t1, measure.t2) >= bucketStart(lastT, iv);
            if (measure.live && measure.t1 > measure.t2) { [measure.t1, measure.t2, measure.p1, measure.p2] = [measure.t2, measure.t1, measure.p2, measure.p1]; }
            invalidate(true);
            emit('measure', { from: Math.min(measure.t1, measure.t2), to: Math.max(measure.t1, measure.t2), change: measure.p2 - measure.p1, pct: ((measure.p2 - measure.p1) / measure.p1) * 100 });
          }
          break;
        case 'jumpLive': scrollToLive(); break;
      }
    }
  }

  const ptr = (type: 'down' | 'move' | 'up' | 'cancel' | 'leave') => (e: PointerEvent) => {
    const { x, y } = local(e);
    if (type === 'down') {
      root.focus({ preventScroll: true });
      try { root.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    const acts = onPointer(gesture, {
      type, id: e.pointerId, x, y, t: performance.now(), kind: e.pointerType as 'mouse' | 'touch' | 'pen',
      button: e.button, shift: e.shiftKey,
    });
    apply(acts);
    if (gesture.longPressAt !== null && !longPressTimer) {
      longPressTimer = d.timeout(() => { longPressTimer = null; apply(onTimer(gesture, performance.now())); }, 460);
    } else if (gesture.longPressAt === null && longPressTimer) { longPressTimer(); longPressTimer = null; }
  };
  d.listen(root, 'pointerdown', ptr('down'));
  d.listen(root, 'pointermove', ptr('move'));
  d.listen(root, 'pointerup', ptr('up'));
  d.listen(root, 'pointercancel', ptr('cancel'));
  d.listen(root, 'pointerleave', ptr('leave'));
  d.listen(root, 'contextmenu', (e: Event) => e.preventDefault());
  d.listen(root, 'dblclick', () => scrollToLive());
  d.listen(root, 'wheel', (e: WheelEvent) => {
    e.preventDefault();
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? h : 1; // lines/pages -> pixels (Firefox)
    apply(onWheel(e.deltaX * k, e.deltaY * k, e.ctrlKey, local(e).x));
  }, { passive: false });
  d.listen(root, 'keydown', (e: KeyboardEvent) => {
    const L = layout();
    if (e.key === 'ArrowLeft') apply([{ type: 'pan', dx: 60 }]);
    else if (e.key === 'ArrowRight') apply([{ type: 'pan', dx: -60 }]);
    else if (e.key in ZOOM_KEYS) apply([{ type: 'zoom', x: L.plotW, factor: ZOOM_KEYS[e.key] }]);
    else if (e.key === 'Home' || e.key === 'End') scrollToLive();
    else if (e.key === 'Escape' && measure) clearMeasure();
    else return;
    e.preventDefault();
  });

  // --- once a second: health, repairs, verification, stats ---
  let lastAnnounce = 0;
  d.interval(() => {
    rate = rate * 0.5 + rateCount * 0.5; rateCount = 0;
    updateHealth();
    sync?.tick();
    if (sync?.lastError) { emit('error', sync.lastError); sync.lastError = null; }
    series.evict(tOf(view, layout().plotW, 0) - TF_MS[tf] * 50);
    emit('stats', { ...series.stats });
    if (Date.now() - lastAnnounce > 5000 && series.m1.last) {
      lastAnnounce = Date.now();
      live.textContent = `${label} ${fmt.price(series.m1.last.c)}, ${health}`;
    }
    invalidate();
  }, 1000);

  // --- startup ---
  if (sync) {
    void (async () => {
      try {
        await sync.syncClock();
        view = initialView(TF_MS[tf], now());
        await sync.loadTimeframe(tf);
      } catch (e) {
        if (!ac.signal.aborted) emit('error', e);
      } finally {
        loading = false;
        if (feed === 'open') series.anchorFirstLive(now());
        updateHealth();
        invalidate();
      }
    })();
  } else {
    loading = false;
    series.liveSince = now(); // host-driven chart: data pushed from now on counts as live coverage
  }
  resize();

  function clearMeasure(): void {
    if (!measure) return;
    measure = null;
    invalidate(true);
    emit('measure', null);
  }

  function ingestUpdates(input: Tick | Bar | ReadonlyArray<Tick | Bar>): void {
    const arr = (Array.isArray(input) ? input : [input]) as Array<Tick | Bar>;
    const ticks: Trade[] = [];
    for (const u of arr) {
      if (u && 'price' in u) ticks.push({ t: u.t, price: u.price, size: u.size ?? 0, id: u.id });
      else if (u && 'o' in u) {
        const k: Kline = { t: bucketStart(u.t, 60_000), o: u.o, h: u.h, l: u.l, c: u.c, v: u.v ?? 0 };
        if (k.t + 60_000 <= now() - series.settleMs) series.ingestKlines('1m', [k], Date.now());
        else if ([k.o, k.h, k.l, k.c].every(Number.isFinite)) { series.m1.upsertOpenBar(k); if (series.liveSince !== null) series.m1.coverage.add(series.liveSince, now()); }
        else series.stats.rejected++;
      } else series.stats.rejected++;
    }
    if (ticks.length) { rateCount += ticks.length; series.ingest(ticks, Date.now()); }
    invalidate();
  }

  function scrollToLive(): void {
    view.followLive = true;
    invalidate();
  }

  const api: Chart = {
    setTimeframe(input) {
      const next = normalizeTf(input);
      if (destroyed || next === tf) return;
      switchTimeframe(view, layout().plotW, TF_MS[next], now(), TF_MS[tf]);
      tf = next;
      price = null;
      measure = null;
      if (sync) void sync.loadTimeframe(next).catch(e => emit('error', e));
      invalidate();
    },
    setHistory(bars, htf) {
      if (destroyed) return;
      const btf = normalizeTf(htf ?? '1m');
      series.reset();
      const iv = TF_MS[btf];
      const ks = bars.map(b => ({ t: bucketStart(b.t, iv), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
      series.ingestKlines(btf, ks, Date.now());
      const last = ks[ks.length - 1];
      if (last && btf === '1m' && last.t + iv > now() - series.settleMs) series.m1.upsertOpenBar(last);
      price = null;
      invalidate();
    },
    pushUpdate(input) { if (!destroyed) ingestUpdates(input); },
    pushTrades(input) { if (!destroyed) ingestUpdates(input as Tick | Tick[]); },
    clearMeasure,
    setFeedStatus(s) {
      if (destroyed) return;
      const was = feed;
      feed = s;
      if (s === 'open' && was !== 'open') {
        series.markLive(now());
        series.lastRecvAt = Date.now(); // the staleness clock restarts with the connection
        // keyless feeds cannot prove what they missed: re-fetch closed bars since the last sealed one
        if (sync && !loading) void sync.backfill().catch(e => emit('error', e));
      }
      if (s !== 'open') series.liveSince = null;
      updateHealth();
      invalidate();
    },
    scrollToLive,
    getVisibleRange() {
      return { from: tOf(view, layout().plotW, 0), to: view.rightT };
    },
    getStats: () => ({ ...series.stats }),
    getHealth: () => health,
    applyOptions(o) {
      if (o.theme) theme = typeof o.theme === 'object' ? o.theme : THEMES[o.theme];
      invalidate();
    },
    resize(width?: number, height?: number) {
      if (width !== undefined) root.style.width = width + 'px';
      if (height !== undefined) root.style.height = height + 'px';
      resize();
    },
    on(evt, cb) {
      (listeners[evt] ??= new Set()).add(cb);
      return () => listeners[evt]?.delete(cb);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      d.dispose();
      for (const k in listeners) delete listeners[k as keyof ChartEvents];
      series.stores.clear();
    },
    get destroyed() { return destroyed; },
  };
  return api;
}
