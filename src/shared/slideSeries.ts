import type { SlideSeries } from './presentation';

export const chartColors = ['08766C', '365CAD'];
export const pieColors = ['59C9B4', '90ACE9', 'F0B357', 'BD9BDE', '75BAD5', 'EE9698', 'B3CA75', 'A4B4C9'];

export function chartValue(value: number, format: string): string {
  const places = /\.(0+)/.exec(format)?.[1].length ?? 0;
  const currency = /[¥￥$]/.exec(format)?.[0] ?? '';
  const percent = format.endsWith('%');
  return currency + (percent ? value * 100 : value).toFixed(places) + (percent ? '%' : '');
}

/** Face away from rising segments, including a one-sided minimum at either end. */
export function labelBelow(values: number[], index: number) {
  const value = values[index];
  const left = values[index - 1] ?? value;
  const right = values[index + 1] ?? value;
  return value <= Math.min(left, right) && value < Math.max(left, right);
}

export function chartDomain(chart: SlideSeries) {
  const low = Math.min(0, ...chart.values);
  const high = Math.max(0, ...chart.values);
  const range = high - low || 1;
  const magnitude = 10 ** Math.floor(Math.log10(range / 5));
  const preferred = [1, 2, 2.5, 5, 10].find((v) => v * magnitude >= range / 5) ?? 10;
  const unit = Number((preferred * magnitude).toPrecision(12));
  const pad = range * 0.06;
  let min = low < 0 ? Math.floor((low - pad) / unit) * unit : 0;
  const max = high > 0 ? Math.ceil((high + pad) / unit) * unit : low === 0 ? 1 : unit;
  // Labels below a valley need a full line of clearance from the category axis.
  // Extend by a whole tick so zero and all existing ticks remain aligned.
  if (
    chart.kind === 'line' &&
    chart.values.some((v, i) => labelBelow(chart.values, i) && v - min < (max - min) * 0.1)
  ) {
    min = Number((min - unit).toPrecision(12));
  }
  return { min, max, unit };
}
