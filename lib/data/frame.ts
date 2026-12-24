// A minimal column-store standing in for the pandas DataFrame the original
// used. Periods run oldest-first, exactly as `_norm_stmt` produced them, so
// `.at(-1)` is always the latest reported period.

import { isNum, MONTHS, type Num } from "@/lib/format";
import { NON_CURRENCY_ITEMS, OUTFLOW_ITEMS } from "@/lib/constants";

export interface Statement {
  /** ISO date strings, ascending. */
  periods: string[];
  /** Line item name -> one value per period (null where not reported). */
  rows: Record<string, (number | null)[]>;
}

export const EMPTY_STATEMENT: Statement = { periods: [], rows: {} };

export interface Statements {
  inc: Statement;
  bs: Statement;
  cf: Statement;
  /** Currency the figures are stated in, where the source says. */
  currency?: string;
}

export const EMPTY_STATEMENTS: Statements = {
  inc: EMPTY_STATEMENT,
  bs: EMPTY_STATEMENT,
  cf: EMPTY_STATEMENT,
};

export function isEmpty(s: Statement | null | undefined): boolean {
  return !s || s.periods.length === 0 || Object.keys(s.rows).length === 0;
}

export function hasCol(s: Statement, name: string): boolean {
  return Boolean(s?.rows[name]);
}

/** One line item's series, aligned to `periods`. Returns null when the company
 *  does not report that line at all — distinct from reporting it as zero. */
export function col(s: Statement | null | undefined, ...names: string[]): (number | null)[] | null {
  if (!s) return null;
  for (const name of names) {
    const series = s.rows[name];
    if (series) return series;
  }
  return null;
}

/** The most recent reported value of a line, skipping trailing gaps. */
export function last(s: Statement | null | undefined, ...names: string[]): number | null {
  const series = col(s, ...names);
  if (!series) return null;
  for (let i = series.length - 1; i >= 0; i--) {
    if (isNum(series[i])) return series[i] as number;
  }
  return null;
}

/** The value one reported period before the most recent one. */
export function prior(s: Statement | null | undefined, ...names: string[]): number | null {
  const series = col(s, ...names);
  if (!series) return null;
  const present = series.filter(isNum) as number[];
  return present.length >= 2 ? present[present.length - 2] : null;
}

/** The first reported value, for CAGR anchors. */
export function first(s: Statement | null | undefined, ...names: string[]): number | null {
  const series = col(s, ...names);
  if (!series) return null;
  for (const v of series) if (isNum(v)) return v;
  return null;
}

/** Every reported value of a line, gaps dropped. */
export function dropna(series: (number | null)[] | null | undefined): number[] {
  return (series ?? []).filter(isNum) as number[];
}

/** Values and their periods, gaps dropped, still aligned to each other. */
export function seriesWithPeriods(
  s: Statement | null | undefined,
  ...names: string[]
): { periods: string[]; values: number[] } {
  const series = col(s, ...names);
  if (!s || !series) return { periods: [], values: [] };
  const periods: string[] = [];
  const values: number[] = [];
  series.forEach((v, i) => {
    if (isNum(v)) {
      periods.push(s.periods[i]);
      values.push(v);
    }
  });
  return { periods, values };
}

/** Years between two period ends, for compounding. Counting columns instead
 *  overstates growth whenever a year is missing. */
export function yearsBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / (365.25 * 86400000);
}

/** Two lines from the most recent period reporting both, so a ratio never
 *  divides this year's profit by an interest bill last disclosed years ago. */
export function lastPair(
  s: Statement | null | undefined, a: string[], b: string[],
): { a: number; b: number; period: string; latest: boolean } | null {
  const left = col(s, ...a);
  const right = col(s, ...b);
  if (!s || !left || !right) return null;
  for (let i = s.periods.length - 1; i >= 0; i--) {
    if (isNum(left[i]) && isNum(right[i])) {
      return { a: left[i] as number, b: right[i] as number, period: s.periods[i], latest: i === s.periods.length - 1 };
    }
  }
  return null;
}

/** A line re-indexed onto another statement's periods. Statements from one
 *  company do not always cover the same years, so pairing them by position
 *  silently compares different ones. */
export function alignTo(
  s: Statement | null | undefined, periods: string[], ...names: string[]
): (number | null)[] | null {
  const series = col(s, ...names);
  if (!s || !series) return null;
  const index = new Map(s.periods.map((p, i) => [p, i]));
  return periods.map((p) => {
    const i = index.get(p);
    return i === undefined ? null : series[i];
  });
}

/** A whole period as a name -> value record, for the row-wise scorers. */
export function rowAt(s: Statement | null | undefined, index: number): Record<string, number | null> {
  if (!s || s.periods.length === 0) return {};
  const i = index < 0 ? s.periods.length + index : index;
  if (i < 0 || i >= s.periods.length) return {};
  const out: Record<string, number | null> = {};
  for (const [name, series] of Object.entries(s.rows)) out[name] = series[i] ?? null;
  return out;
}

export function latestRow(s: Statement | null | undefined): Record<string, number | null> {
  return rowAt(s, -1);
}

/** Convert monetary lines into the display currency, leaving share counts and
 *  per-share figures alone. */
export function toDisplay(s: Statement | null | undefined, rate: number): Statement {
  if (!s) return EMPTY_STATEMENT;
  if (rate === 1) return s;
  const rows: Record<string, (number | null)[]> = {};
  for (const [name, series] of Object.entries(s.rows)) {
    rows[name] = NON_CURRENCY_ITEMS.has(name)
      ? series
      : series.map((v) => (isNum(v) ? v * rate : null));
  }
  return { periods: s.periods, rows };
}

/** Whether the last four quarters really are four consecutive quarters. A feed
 *  that skips one would otherwise have fifteen months summed and labelled as
 *  twelve. */
export function hasFullYear(s: Statement | null | undefined): boolean {
  if (!s || s.periods.length < 4) return false;
  const [first, last] = [s.periods[s.periods.length - 4], s.periods[s.periods.length - 1]];
  const days = (Date.parse(last) - Date.parse(first)) / 86400000;
  return days >= 250 && days <= 300;
}

const AVERAGED_ITEMS = new Set(["Basic Average Shares", "Diluted Average Shares", "Tax Rate For Calcs"]);

/** Cash balances are levels, not flows: a trailing year ends with the latest
 *  quarter's closing cash and opens with the first quarter's opening cash. */
const LATEST_ITEMS = new Set(["End Cash Position"]);
const FIRST_ITEMS = new Set(["Beginning Cash Position"]);

/** Trailing-twelve-month flow statement: the last four reported quarters
 *  summed, stamped with the latest quarter end. Share counts and rates are
 *  averaged, because four quarters of the same shares are not four times the
 *  shares. A line missing any quarter is left blank rather than understated,
 *  and nothing is returned at all unless the four quarters are consecutive. */
export function ttmFromQuarters(s: Statement | null | undefined): Statement {
  if (!s || !hasFullYear(s)) return EMPTY_STATEMENT;
  const rows: Record<string, (number | null)[]> = {};
  for (const [name, series] of Object.entries(s.rows)) {
    if (LATEST_ITEMS.has(name) || FIRST_ITEMS.has(name)) {
      rows[name] = [series.slice(-4)[LATEST_ITEMS.has(name) ? 3 : 0] ?? null];
      continue;
    }
    const window = series.slice(-4).filter(isNum) as number[];
    if (window.length < 4) {
      rows[name] = [null];
      continue;
    }
    const total = window.reduce((a, b) => a + b, 0);
    rows[name] = [AVERAGED_ITEMS.has(name) ? total / 4 : total];
  }
  return { periods: [s.periods[s.periods.length - 1]], rows };
}

/** Keep only the most recent period — balance sheet items are stocks, not
 *  flows, so a TTM balance sheet is the latest quarter end, not a sum. */
export function tailOne(s: Statement | null | undefined): Statement {
  if (!s || s.periods.length === 0) return EMPTY_STATEMENT;
  const i = s.periods.length - 1;
  const rows: Record<string, (number | null)[]> = {};
  for (const [name, series] of Object.entries(s.rows)) rows[name] = [series[i] ?? null];
  return { periods: [s.periods[i]], rows };
}

/** Categorical x-axis labels; keeps the chart library from inventing '2021.5'
 *  ticks on what is really a sequence of fiscal periods. */
export function yearLabels(periods: string[], basis = "Annual"): string[] {
  return periods.map((p) => {
    const d = new Date(p);
    if (Number.isNaN(d.getTime())) return String(p).slice(0, 10);
    if (basis === "Quarterly") {
      return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    }
    if (basis === "TTM") return `TTM to ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    return `FY${d.getUTCFullYear()}`;
  });
}

/** Period-on-period change of a series, aligned to the same periods. */
export function pctChange(values: (number | null)[]): (number | null)[] {
  return values.map((v, i) => {
    if (i === 0) return null;
    const prev = values[i - 1];
    if (!isNum(v) || !isNum(prev) || prev === 0) return null;
    return v / prev - 1;
  });
}

/** Growth of one statement line between two periods, as a fraction. Null when
 *  the earlier figure is a loss or zero, where a percentage has no meaning:
 *  going from -100 to 50 is not "-150%". */
export function lineGrowth(name: string, now: Num, before: Num): number | null {
  if (!isNum(now) || !isNum(before) || before === 0) return null;
  if (before > 0) return now / before - 1;
  return OUTFLOW_ITEMS.has(name) && now <= 0 ? now / before - 1 : null;
}

export function sum(series: (number | null)[] | null | undefined): number {
  return dropna(series).reduce((a, b) => a + b, 0);
}

export function median(values: number[]): number | null {
  const v = values.filter(isNum).slice().sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function mean(values: Num[]): number | null {
  const v = values.filter(isNum) as number[];
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

export function quantile(values: number[], q: number): number | null {
  const v = values.filter(isNum).slice().sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return v[lo];
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

export function stdev(values: number[], ddof = 1): number | null {
  const v = values.filter(isNum);
  if (v.length <= ddof) return null;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  const varsum = v.reduce((a, b) => a + (b - m) ** 2, 0);
  return Math.sqrt(varsum / (v.length - ddof));
}
