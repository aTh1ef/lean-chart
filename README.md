# LeanChart

A live financial charting library built from scratch for the Twelve Data hackathon: **TypeScript + Canvas 2D,
zero runtime dependencies, ~15 KB gzipped**. It loads history, applies a live WebSocket stream, survives
reconnects, duplicates, out-of-order updates and missing intervals, and **shows you the truth about the data**
instead of drawing over the holes.

Every choice (and every rejected alternative) is argued in **[DECISIONS.md](DECISIONS.md)**.

![A missing interval stays hatched instead of being bridged](docs/missing-interval.png)

## What is different

1. **Data-integrity layer.** Time with no data is hatched, never interpolated. A strip under the time axis marks
   each bar: green = live-covered, red = missing, **amber = repaired from REST after a dropout**, blue dot = late
   ticks. A health badge reports LIVE / RECONNECTING / REPAIRING / STALE with honest counters.
2. **Pinned, live measure.** Shift-drag (or long-press on touch). It stays after release and, if it ends on the
   live bar, keeps tracking the live price: Δ, %, bars, elapsed time, range.

![After a 20 s dropout: reconnected, the missed minute filled from REST and marked amber](docs/dropout-repaired.png)

## Run it

Requires Node 20+.

```bash
npm install
cp .env.example .env   # put your TWELVEDATA_API_KEY in .env (git-ignored, read only by the local server)
npm run dev            # demo + Twelve Data proxy at http://localhost:5173
npm test               # 79 tests, all in Node (no browser); tests/judging.test.ts maps 1:1 to the judging criteria
npm run check:core     # compiles src/core with NO DOM types: the portability proof
npm run build          # dist/lean-chart.esm.js and dist/lean-chart.iife.js (window.LeanChart)
```

No key? Open `http://localhost:5173/?source=mock` (offline, shaped like Twelve Data, with a 20-minute hole in
its history) or `?source=binance` (public API, has trade ids).

**Try in the demo:** drag to pan, wheel or pinch to zoom, hover or tap for the crosshair, shift-drag for a pinned
measure, double-click to return to live. The **Chaos** buttons break the feed on purpose (drop 20 s, kill the
socket, replay 50 updates, shuffle, delay, inject garbage) so you can watch the chart heal. **Create/destroy ×50**
proves `destroy()` leaves nothing behind (the registration counter returns to its baseline).
`/harness.html` is a plain `<script>` page with no bundler and no loader, driven only by `setHistory` + `pushUpdate`.

The Twelve Data key never reaches the browser: `server/dev.mjs` holds it, allow-lists requests, caches REST for
60 s, caps spending at 7 credits/min and shares one upstream WebSocket between all tabs.

## How it maps to the judging criteria

| Criterion | Where to look |
|---|---|
| Live feed, scales, edge cases | `src/core/series.ts`, `store.ts`, `coverage.ts`, `view.ts`; Chaos buttons; DECISIONS §4 |
| API, integration, cleanup | `src/chart.ts` (public API), `src/dom/disposables.ts`, `demo/harness.html`, Create/destroy ×50 |
| Architecture and portability | `src/core/` has no DOM (`npm run check:core`), renders through a display list (`scene.ts`) |
| Product judgment and original features | DECISIONS §1–2: research, the integrity layer, the pinned measure |
| Decision-making | DECISIONS §6–8: what was left out, what didn't work out, known limits |
| Data hygiene | DECISIONS §5; no globals, visible-range rendering, bounded memory, key kept server-side |

## API

```ts
const chart = createChart(el, { loader: twelveDataLoader('BTC/USD'), timeframe: '1min', label: 'BTC/USD' });
const feed = connectTwelveData('BTC/USD', { onTrades: t => chart.pushUpdate(t), onStatus: s => chart.setFeedStatus(s) });

chart.setHistory(bars);            // replace the series (1m bars {t,o,h,l,c,v?}); closed bars sealed, open bar upserted
chart.pushUpdate(tick | bar);      // {t, price, size?, id?} or {t,o,h,l,c,v?}: safe for duplicates and out-of-order
chart.setTimeframe('5min');        // '1m'|'5m'|... or '1min'|'5min'|'1day'|...; keeps the right edge and bar spacing
chart.setFeedStatus('open');       // 'connecting' | 'open' | 'closed': drives health + backfill after reconnect
chart.resize();  chart.resize(800, 400);   // auto via ResizeObserver too
chart.on('crosshair' | 'measure' | 'health' | 'stats' | 'error', cb);   // returns an unsubscribe function
chart.clearMeasure();  chart.scrollToLive();  chart.applyOptions({ theme: 'light' });
chart.destroy();                   // idempotent; removes every listener, observer, interval, frame, in-flight request
```

The chart owns no sockets: the host's feed calls `pushUpdate`/`setFeedStatus`, so `destroy()` + `feed.close()`
tears everything down (the demo's "Create/destroy ×50" button checks the registration count returns to baseline).
Plain `<script>`: `dist/lean-chart.iife.js` exposes the same API on `window.LeanChart`; see `demo/harness.html` (http://localhost:5173/harness.html), a no-bundler, no-loader page driven only by `setHistory` + `pushUpdate`.

## Layers

| Layer | Files | DOM? |
|---|---|---|
| Core: data, rules, scales, gestures, display list | `src/core/*` | **no** (runs in Node; tests prove it) |
| Painter: executes the display list | `src/render/canvas2d.ts` | canvas only |
| Shell: DOM events, sizing, lifecycle | `src/chart.ts`, `src/dom/disposables.ts` | yes |
| Transports (demo) | `src/feed/*` | network |

Flutter port: `core/` translates file-by-file; the painter becomes a `CustomPainter` over the same `Cmd` list.

## Validation against real data (Dec 13, 2026)

| Check | Result |
|---|---|
| Rebuild 4 closed 1m candles from raw Binance aggTrades, **shuffled + 50 injected dupes each**, compare to Binance's own klines | **exact match**: O/H/L/C, volume, trade count (2,208 / 3,235 / 6,751 / 2,816) |
| 1h kline vs aggregate of its 60 × 1m klines | exact match (vol 590.27203) → derived higher-TF tails are sound |
| Content dedupe `(time, price, size)` on 1,000 real trades | would delete **18 BTC / 13 DOGE real trades** → rejected; dedupe by trade id |
| Live aggTrade ids over 10 s (235 msgs) | contiguous, 0 gaps → a missing id proves a missed trade |
| Feed rate | **23.5 msg/s** (not ~1/s): ingest batches, render coalesces to 1 frame |
| Local clock vs exchange | **~1.1 s behind** → all "future/closed/stale" checks use server time |
| Quiet minutes | Binance returns zero-volume klines (ZILBTC: 988/1000) → drawn as a flat tick, never as a gap |
| Weekly buckets | Binance weeks start Monday; `floor(t/week)` gives Thursday → offset applied |
| Hosts | `data-api.binance.vision` + `data-stream.binance.vision`: reachable, CORS `*`, no key |

## In-browser results (demo, 13 Dec 2026)

Twelve Data (live, BTC/USD):
- loads 5000 × 1m bars (1 credit); 5m/15m/1h derived (0 credits); 4h/1d/1w native (1 credit each, cached 60 s).
- Dup 50 → `late 4`, `dupes 0`, candles unchanged. Garbage → `rejected 2`.
- Drop 20 s → RECONNECTING → LIVE; the dropout is hatched, then filled from REST and marked amber (`bars repaired`).
- Pinned measure stays after release; ending on the live bar it tracks the live price.

Binance (trade ids): Dup 50 → `dupes 50`; Lose 40 silently → `holes 1`, `repaired 40` (13 s in the Playwright run: the repair waits 1.5 s to rule out reordering, then pages through REST).
Mock: the 20-minute history hole stays hatched; kill → reconnect → live.
Create/destroy × 50 → registrations 14 → 714 → **14** (nothing leaked).

## Not done yet

Touch testing on a real phone (gestures are unit-tested only) · price-axis drag/lock · per-bar `partial` outline ·
production proxy (auth, per-user limits).
