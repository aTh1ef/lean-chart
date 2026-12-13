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

No key? The demo opens the offline mock automatically: `http://localhost:5173/?source=mock` (offline, shaped like Twelve Data, with a 20-minute hole in
its history) or `?source=binance` (public API, has trade ids).

**Try in the demo:** drag to pan, wheel or pinch to zoom, hover or tap for the crosshair, shift-drag for a pinned
measure, double-click to return to live. The **Chaos** buttons break the feed on purpose (drop 20 s, kill the
socket, replay 50 updates, shuffle, delay, inject garbage) so you can watch the chart heal. **Create/destroy ×50**
proves `destroy()` leaves nothing behind (the registration counter returns to its baseline).
`/harness.html` is a plain `<script>` page with no bundler and no loader, driven only by `setHistory` + `pushUpdate`.

The Twelve Data key never reaches the browser: `server/dev.mjs` holds it, allow-lists requests, caches REST for
60 s, caps spending at 7 credits/min and shares one upstream WebSocket between all tabs.

## How to use it

### 1. Install

The library is not on npm; install it straight from GitHub (it builds itself on install):

```bash
npm install github:aTh1ef/lean-chart
```

Or clone this repo, run `npm install && npm run build`, and copy `dist/` into your project.

### 2. Give it a container with a size

The chart fills its container and follows it with a `ResizeObserver`, so the container needs a height:

```html
<div id="chart" style="height: 480px"></div>
```

### 3a. Plain HTML, no build step

```html
<script src="lean-chart.iife.js"></script>   <!-- from dist/ -->
<script>
  const chart = LeanChart.createChart(document.getElementById('chart'), { label: 'BTC/USD' });
  chart.setHistory(bars);                          // [{ t, o, h, l, c, v? }], t = bar start in ms (UTC)
  socket.onmessage = e => {
    const m = JSON.parse(e.data);
    chart.pushUpdate({ t: m.timestamp * 1000, price: m.price });
  };
</script>
```

A complete working page is [demo/harness.html](demo/harness.html).

### 3b. TypeScript or an ES-module bundler

```ts
import { createChart, type Bar, type Tick } from 'lean-chart';

const chart = createChart(document.getElementById('chart')!, {
  timeframe: '1min',          // '1m' | '5m' | '15m' | '1h' | '4h' | '1d' | '1w', or '1min' | '5min' | '1day' ...
  theme: 'dark',              // or 'light', or your own Theme object
  priceDecimals: 2,
  label: 'BTC/USD',           // shown in the health badge
  timeZone: 'UTC',            // axis labels; defaults to the browser's zone
  touchMode: 'pan-y',         // 'pan-y' lets a vertical swipe scroll the page; 'capture' keeps all touches
});
```

Types ship with the package; there is nothing extra to install.

### 4. Feed it data

**You own the connection, the chart owns the rules.** Push whatever arrives; duplicates, late and out-of-order
updates are handled inside.

```ts
chart.setHistory(bars);                       // 1m bars; replaces the series
chart.setFeedStatus('connecting');            // tell it about your socket: 'connecting' | 'open' | 'closed'
ws.onopen    = () => chart.setFeedStatus('open');
ws.onclose   = () => chart.setFeedStatus('closed');   // the badge shows RECONNECTING, the gap is hatched
ws.onmessage = e => chart.pushUpdate(toTick(e));      // { t, price, size?, id? } or a bar { t, o, h, l, c, v? }
```

Pass `id` when your feed has trade ids: duplicates are then dropped exactly. Without ids, repeats are treated as
real prices (they cannot change high or low), and ticks for an older minute only widen that bar.

### 5. Or let it fetch history and repair gaps itself

Give it a `loader` and it loads history, pages older data when you pan left, and after every reconnect
fetches the closed bars it missed (marked amber in the strip):

```ts
import { createChart, twelveDataLoader, connectTwelveData } from 'lean-chart';

const chart = createChart(el, { loader: twelveDataLoader('BTC/USD'), label: 'BTC/USD' });
const feed = connectTwelveData('BTC/USD', {
  onTrades: t => chart.pushUpdate(t),
  onStatus: s => chart.setFeedStatus(s),
});
```

`twelveDataLoader` calls `/td/time_series` and `connectTwelveData` opens `/td/ws` on your own origin: serve them
with a proxy that holds the key, as `server/dev.mjs` does. Never put the key in browser code. Any other source
works by implementing the `Loader` interface:

```ts
const myLoader: Loader = {
  async klines(tf, { startTime, endTime, limit }, signal) {
    // signal is a real AbortSignal in the browser; the core only types it structurally (no DOM types)
    const res = await fetch(`/api/bars?tf=${tf}&from=${startTime ?? ''}&to=${endTime ?? ''}&limit=${limit}`, { signal: signal as AbortSignal });
    return res.json();                        // [{ t, o, h, l, c, v }], oldest first
  },
  settleMs: 5_000,                            // how long after a bar ends your server publishes it as final
};
```

### 6. Listen

```ts
const off = chart.on('crosshair', x => x && showDetails(x.candle));   // also 'measure', 'health', 'stats', 'error'
off();                                                               // every on() returns its unsubscribe
```

### 7. Clean up

```ts
feed.close();       // your connection
chart.destroy();    // removes its canvases, listeners, observers, timers, animation frames and pending requests
```

The chart never opens sockets of its own, so these two calls leave nothing running. In a framework, call them
in your component's unmount hook.

### Embedded views and mobile

Works in a WebView or an iframe: touch drag pans, pinch zooms, a tap pins the crosshair, a long press starts a
measure, and a double tap returns to live. Canvases are sized for the device pixel ratio, so they stay sharp on
phones.

## How it maps to the judging criteria

| Criterion | Where to look |
|---|---|
| Live feed, scales, edge cases | `src/core/series.ts`, `store.ts`, `coverage.ts`, `view.ts`; Chaos buttons; DECISIONS §4 |
| API, integration, cleanup | `src/chart.ts` (public API), `src/dom/disposables.ts`, `demo/harness.html`, Create/destroy ×50 |
| Architecture and portability | `src/core/` has no DOM (`npm run check:core`), renders through a display list (`scene.ts`) |
| Product judgment and original features | DECISIONS §1–2: research, the integrity layer, the pinned measure |
| Decision-making | DECISIONS §6–8: what was left out, what didn't work out, known limits |
| Data hygiene | DECISIONS §5; no globals, visible-range rendering, bounded memory, key kept server-side |

## API reference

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

## Browsers tested

| Engine | How | Result |
|---|---|---|
| Chromium (Chrome) | Playwright, desktop + 375 px phone + iframe, DPR 1 and 2 | all checks pass |
| WebKit (Safari's engine) | Playwright, desktop 1280×800 + iPhone 13 emulation (DPR 3, touch) | all checks pass: tap crosshair, pan, pinch, long-press measure, chaos buttons, reconnect, timeframes, harness, create/destroy ×50 back to baseline, no console errors |
| Real phone | demo opened over Wi-Fi on a physical phone | works: tap crosshair, drag, pinch, long-press measure, double-tap live |
| Firefox | not run: Playwright's Firefox build would not start on the test machine (Windows side-by-side error) | untested |

To try it on a phone: run the server **without a key** (so nothing on your network can spend credits) with
`HOST=0.0.0.0 npm run dev` and open `http://<your-computer's-LAN-IP>:5173` on the phone (same Wi-Fi).

## Not done yet

Firefox (see above) · price-axis drag/lock · per-bar `partial` outline · production proxy (auth, per-user limits).
