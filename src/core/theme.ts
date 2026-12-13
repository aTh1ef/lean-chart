export interface Theme {
  bg: string;
  grid: string;
  text: string;
  textStrong: string;
  up: string;
  down: string;
  cross: string;
  labelBg: string;
  labelText: string;
  missing: string;
  covered: string;
  revised: string;
  late: string;
  panel: string;
  measureUp: string;
  measureDown: string;
  font: string;
  fontBold: string;
}

const font = '11px system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
const fontBold = '600 11px system-ui, -apple-system, Segoe UI, Roboto, sans-serif';

export const THEMES: Record<'dark' | 'light', Theme> = {
  dark: {
    bg: '#0f1218', grid: '#1b2029', text: '#8a93a6', textStrong: '#d7dce6', up: '#26a69a', down: '#ef5350',
    cross: '#6b7488', labelBg: '#363c4a', labelText: '#f0f2f6', missing: '#ef5350', covered: '#26a69a',
    revised: '#f5a524', late: '#42a5f5', panel: 'rgba(23,27,36,0.92)', measureUp: 'rgba(38,166,154,0.18)',
    measureDown: 'rgba(239,83,80,0.18)', font, fontBold,
  },
  light: {
    bg: '#ffffff', grid: '#eef0f4', text: '#5f6b7d', textStrong: '#1c2230', up: '#089981', down: '#e23a3a',
    cross: '#9aa3b2', labelBg: '#3b4251', labelText: '#ffffff', missing: '#e23a3a', covered: '#089981',
    revised: '#d98a00', late: '#1e88e5', panel: 'rgba(255,255,255,0.94)', measureUp: 'rgba(8,153,129,0.14)',
    measureDown: 'rgba(226,58,58,0.14)', font, fontBold,
  },
};
