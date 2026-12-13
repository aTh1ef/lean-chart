// Demo harness: everything here goes through the public API only.
import { createChart, binanceLoader, connectBinance, twelveDataLoader, connectTwelveData, mockSource, createChaos, Disposables, TIMEFRAMES, type Chart, type Chaos, type TfId, type Loader, type FeedHandlers, type LiveFeed } from '../src/index';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const DECIMALS: Record<string, number> = { BTCUSDT: 2, ETHUSDT: 2, SOLUSDT: 2, DOGEUSDT: 5, 'XRP/USD': 4 };
type Source = 'twelvedata' | 'mock' | 'binance';
const SYMBOLS: Record<Source, string[]> = {
  twelvedata: ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD'],
  mock: ['MOCK/USD'],
  binance: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'],
};
function transport(source: Source, symbol: string): { loader: Loader; connect(h: FeedHandlers): LiveFeed } {
  if (source === 'twelvedata') return { loader: twelveDataLoader(symbol), connect: h => connectTwelveData(symbol, h) };
  if (source === 'binance') return { loader: binanceLoader(symbol), connect: h => connectBinance(symbol, h) };
  return mockSource();
}

interface Mounted { chart: Chart; chaos: Chaos; kill(): void; destroy(): void; }

function mount(el: HTMLElement, symbol: string, tf: TfId, theme: 'dark' | 'light'): Mounted {
  const tp = transport(source, symbol);
  const chart = createChart(el, { loader: tp.loader, timeframe: tf, label: symbol, priceDecimals: DECIMALS[symbol] ?? 2, theme });
  const chaos = createChaos({ onTrades: t => chart.pushUpdate(t), onStatus: s => chart.setFeedStatus(s) });
  const feed = tp.connect(chaos.handlers);
  chart.on('health', h => log(`${symbol} health → <b>${h}</b>`));
  chart.on('error', e => log(`${symbol} error: ${(e as Error)?.message ?? e}`));
  chart.on('measure', m => m && log(`measure: ${m.change >= 0 ? '+' : ''}${m.change.toFixed(2)} (${m.pct.toFixed(2)}%) over ${Math.round((m.to - m.from) / 60000)} min`));
  return {
    chart,
    chaos,
    kill: () => feed.kill(),
    destroy() { feed.close(); chaos.close(); chart.destroy(); },
  };
}

const logLines: string[] = [];
function log(html: string): void {
  logLines.unshift(`${new Date().toLocaleTimeString()}  ${html}`);
  logLines.length = Math.min(logLines.length, 3);
  $('log').innerHTML = logLines.join('<br>');
}

let tf: TfId = '1m';
let theme: 'dark' | 'light' = 'dark';
let source: Source = (new URLSearchParams(location.search).get('source') as Source) || 'twelvedata';
let symbol = SYMBOLS[source][0];
const symSel = $<HTMLSelectElement>('symbol');
const fillSymbols = () => { symSel.innerHTML = SYMBOLS[source].map(s => `<option>${s}</option>`).join(''); symSel.value = symbol; };
fillSymbols();
$<HTMLSelectElement>('source').value = source;
$<HTMLSelectElement>('source').onchange = e => {
  source = (e.target as HTMLSelectElement).value as Source;
  symbol = SYMBOLS[source][0];
  fillSymbols();
  a.destroy();
  a = mount($('paneA'), symbol, tf, theme);
  log(`source: ${source}`);
};
let a: Mounted = mount($('paneA'), symbol, tf, theme);
let b: Mounted | null = null;

// timeframe buttons
const tfBox = $('tfs');
for (const t of TIMEFRAMES) {
  const btn = document.createElement('button');
  btn.textContent = t;
  btn.className = t === tf ? 'on' : '';
  btn.onclick = () => {
    tf = t;
    tfBox.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.textContent === t));
    a.chart.setTimeframe(t);
  };
  tfBox.appendChild(btn);
}

$<HTMLSelectElement>('symbol').onchange = e => {
  symbol = (e.target as HTMLSelectElement).value;
  a.destroy(); // full teardown + fresh instance: shows destroy() leaves nothing behind
  a = mount($('paneA'), symbol, tf, theme);
  log(`switched to ${symbol}`);
};
$('live').onclick = () => a.chart.scrollToLive();
$('theme').onclick = () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  $('theme').textContent = theme === 'dark' ? 'Light' : 'Dark';
  a.chart.applyOptions({ theme });
  b?.chart.applyOptions({ theme });
};
$('split').onclick = () => {
  const main = $('main');
  if (b) {
    b.destroy(); b = null;
    $('paneB')?.remove();
    main.classList.remove('split');
    $('split').classList.remove('on');
    return;
  }
  const pane = document.createElement('div');
  pane.className = 'pane'; pane.id = 'paneB';
  main.appendChild(pane);
  main.classList.add('split');
  $('split').classList.add('on');
  const list = SYMBOLS[source];
  b = mount(pane, list.find(s => s !== symbol) ?? symbol, '5m', theme);
};

// chaos
$('drop').onclick = () => { a.chaos.drop(20_000); log('chaos: network drop for 20 s (trades during it are lost)'); };
$('kill').onclick = () => { a.kill(); log('chaos: socket killed (real close, auto-reconnect with backoff)'); };
$('skip').onclick = () => { a.chaos.skip(40); log('chaos: next 40 trades silently lost (no disconnect signal)'); };
$('dup').onclick = () => { a.chaos.duplicate(50); log('chaos: re-sent last 50 updates'); };
$('clear').onclick = () => a.chart.clearMeasure();
$('garbage').onclick = () => { a.chaos.garbage(); log('chaos: injected a future-dated trade and a NaN price'); };
const toggle = (id: string, fn: (on: boolean) => void) => {
  const el = $(id);
  el.onclick = () => { const on = !el.classList.contains('on'); el.classList.toggle('on', on); fn(on); log(`chaos: ${id} ${on ? 'on' : 'off'}`); };
};
toggle('shuffle', on => a.chaos.shuffle(on));
toggle('late', on => a.chaos.late(on));

// lifecycle stress: 50 offline charts created and destroyed; the registration count must return to baseline
let stressing = false;
$('stress').onclick = async () => {
  if (stressing) return;
  stressing = true;
  const before = Disposables.lasting;
  const host = document.createElement('div');
  Object.assign(host.style, { position: 'absolute', left: '-9999px', width: '400px', height: '300px' });
  document.body.appendChild(host);
  const charts: Chart[] = [];
  for (let i = 0; i < 50; i++) {
    const c = createChart(host, { timeframe: '1m' });
    c.pushTrades({ t: Date.now(), price: 100 + i, size: 1, id: i });
    charts.push(c);
  }
  const peak = Disposables.lasting;
  await new Promise(r => requestAnimationFrame(r));
  charts.forEach(c => c.destroy());
  host.remove();
  stressing = false;
  const after = Disposables.lasting;
  log(`stress: listeners/observers/intervals baseline ${before} → peak ${peak} → after destroy <b>${after}</b> ${after === before ? '✓ nothing leaked' : '✗ LEAK'}`);
};
setInterval(() => { $('live-count').textContent = `registrations: ${Disposables.lasting} (+${Disposables.transient} pending)`; }, 500);

// expose for console testing (demo only; the library itself never touches window)
(window as unknown as Record<string, unknown>).demo = { get a() { return a; }, get b() { return b; } };
