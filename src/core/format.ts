import type { Formatters } from './scene';

/** Default formatters. Fixed precision from the instrument (never float toString), labels in local time. */
export function createFormatters(priceDecimals: number, timeZone?: string): Formatters {
  const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: priceDecimals, maximumFractionDigits: priceDecimals });
  const hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone });
  const dm = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone });
  const my = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric', timeZone });
  const full = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone });
  const DAY = 86_400_000;
  return {
    price: p => price.format(p),
    volume: v => (v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(2) + 'K' : v.toFixed(v < 10 ? 3 : 1)),
    time: (t, step) => (step >= 28 * DAY ? my.format(t) : step >= DAY ? dm.format(t) : hm.format(t) === '00:00' ? dm.format(t) : hm.format(t)),
    full: t => full.format(t),
    duration: ms => {
      const m = Math.round(ms / 60_000);
      if (m < 60) return `${m}m`;
      const h = Math.floor(m / 60);
      if (h < 48) return `${h}h ${m % 60}m`;
      return `${Math.floor(h / 24)}d ${h % 24}h`;
    },
  };
}
