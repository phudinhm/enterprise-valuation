// Valuation models. Every one returns its components so a result can be shown
// as a bridge rather than a single opaque number.

import { isNum, clamp, safeDiv, type Num } from "@/lib/format";
import { alignTo, last, seriesWithPeriods, type Statement } from "@/lib/data/frame";

export interface DcfResult {
  fairValue: number;
  enterpriseValue: number;
  equityValue: number;
  pvExplicit: number;
  pvTerminal: number;
  terminalShare: number | null;
  /** Value at the end of the forecast, before discounting. */
  terminalValue: number;
  projectedFcf: number[];
  waccUsed: number;
}

/** Growth in the fade stage: a constant rate, or "fade" for a straight line
 *  from the stage-1 rate down to the terminal rate. */
export type FadeGrowth = number | "fade" | null;

export interface DcfOptions {
  years2?: number;
  /** Cash arrives through the year rather than on its last day. */
  midYear?: boolean;
}

/** Three-phase DCF: an explicit high-growth stage, a fade stage, then a
 *  Gordon-growth terminal value. */
export function dcf(
  fcf: Num, g1: Num, years1: number, g2: FadeGrowth, wacc: Num, terminalG: Num,
  netDebt: Num, shares: Num, years2OrOptions: number | DcfOptions = 5,
): DcfResult | null {
  if (![fcf, g1, wacc, terminalG, shares].every(isNum) || !shares) return null;
  const opts: DcfOptions = typeof years2OrOptions === "number" ? { years2: years2OrOptions } : years2OrOptions;
  const years2 = Math.trunc(opts.years2 ?? 5);
  let w = wacc as number;
  const tg = terminalG as number;
  // Keep the Gordon denominator positive; a discount rate at or below the
  // perpetual growth rate implies infinite value, which is not a valuation.
  if (w <= tg) w = tg + 0.015;

  const flows: number[] = [];
  let cur = fcf as number;
  for (let i = 0; i < Math.trunc(years1); i++) {
    cur *= 1 + (g1 as number);
    flows.push(cur);
  }
  for (let i = 1; i <= years2; i++) {
    const rate = g2 === "fade"
      ? (g1 as number) + ((tg - (g1 as number)) * i) / (years2 + 1)
      : isNum(g2) ? g2 : 0;
    cur *= 1 + rate;
    flows.push(cur);
  }
  if (!flows.length) return null;

  const n = flows.length;
  const timing = opts.midYear ? 0.5 : 0;
  const pvExplicit = flows.reduce((a, f, i) => a + f / Math.pow(1 + w, i + 1 - timing), 0);
  const terminal = (flows[n - 1] * (1 + tg)) / (w - tg);
  const pvTerminal = terminal / Math.pow(1 + w, n - timing);
  const ev = pvExplicit + pvTerminal;
  const equity = ev - (isNum(netDebt) ? netDebt : 0);

  return {
    fairValue: equity / (shares as number),
    enterpriseValue: ev,
    equityValue: equity,
    pvExplicit,
    pvTerminal,
    terminalShare: safeDiv(pvTerminal, ev),
    terminalValue: terminal,
    projectedFcf: flows,
    waccUsed: w,
  };
}

/** Reverse DCF: the stage-1 growth rate that makes the model agree with today's
 *  share price. Value rises with growth, so a bisection finds it. */
export function impliedGrowth(
  price: Num, fcf: Num, years1: number, g2: FadeGrowth, wacc: Num, terminalG: Num,
  netDebt: Num, shares: Num, options: DcfOptions = {},
): number | null {
  if (!isNum(price) || price <= 0 || !isNum(fcf) || fcf <= 0) return null;
  const fv = (g: number) => dcf(fcf, g, years1, g2, wacc, terminalG, netDebt, shares, options)?.fairValue ?? null;
  let lo = -0.6;
  let hi = 1.0;
  const low = fv(lo);
  const high = fv(hi);
  if (low === null || high === null || price < low || price > high) return null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const v = fv(mid);
    if (v === null) return null;
    if (v < price) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Cash flow to the whole firm, which is what WACC discounts and net debt is
 *  subtracted from. Reported free cash flow is after interest, so the after-tax
 *  interest is added back; stock pay is a real cost the cash flow omits. */
export function toFcff(fcf: number, interest: Num, taxRate: number, sbc: Num): number {
  return fcf + (isNum(interest) ? Math.abs(interest) * (1 - taxRate) : 0) - (isNum(sbc) ? Math.abs(sbc) : 0);
}

export interface DcfInputs {
  fcf: number;
  g1: number;
  years1: number;
  wacc: number;
  terminalG: number;
  netDebt: number;
  shares: number;
}

/** Mid-year, linear-fade fair value per share: the basis every panel shares. */
export function fairValueOf(x: DcfInputs): number | null {
  return dcf(x.fcf, x.g1, x.years1, "fade", x.wacc, x.terminalG, x.netDebt, x.shares, { midYear: true })
    ?.fairValue ?? null;
}

export interface TornadoRow {
  label: string;
  lowInput: string;
  highInput: string;
  low: number;
  high: number;
}

/** One input moved at a time through the full model, largest swing first. */
export function tornado(base: DcfInputs): TornadoRow[] {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const moves: [string, Partial<DcfInputs>, Partial<DcfInputs>, string, string][] = [
    ["Discount rate ±1pt", { wacc: base.wacc - 0.01 }, { wacc: base.wacc + 0.01 }, pct(base.wacc - 0.01), pct(base.wacc + 0.01)],
    ["Stage 1 growth ±3pt", { g1: base.g1 - 0.03 }, { g1: base.g1 + 0.03 }, pct(base.g1 - 0.03), pct(base.g1 + 0.03)],
    ["Terminal growth ±0.5pt", { terminalG: base.terminalG - 0.005 }, { terminalG: base.terminalG + 0.005 }, pct(base.terminalG - 0.005), pct(base.terminalG + 0.005)],
    ["Starting cash flow ±10%", { fcf: base.fcf * 0.9 }, { fcf: base.fcf * 1.1 }, "-10%", "+10%"],
    ["Stage 1 length ±2y", { years1: base.years1 - 2 }, { years1: base.years1 + 2 }, `${base.years1 - 2}y`, `${base.years1 + 2}y`],
  ];
  const rows: TornadoRow[] = [];
  for (const [label, down, up, lowInput, highInput] of moves) {
    const low = fairValueOf({ ...base, ...down });
    const high = fairValueOf({ ...base, ...up });
    if (isNum(low) && isNum(high)) rows.push({ label, lowInput, highInput, low, high });
  }
  return rows.sort((a, b) => Math.abs(b.high - b.low) - Math.abs(a.high - a.low));
}

/** Price-to-book a lender earns: (ROE - g) / (cost of equity - g). The method
 *  for balance-sheet businesses, where a cash flow DCF has nothing to work on. */
export function justifiedPb(roe: Num, costEquity: Num, g: number): number | null {
  if (!isNum(roe) || !isNum(costEquity) || costEquity <= g || roe <= g) return null;
  return (roe - g) / (costEquity - g);
}

/** Graham's defensive-investor ceiling: √(22.5 × EPS × book value). */
export function grahamNumber(eps: Num, bvps: Num): number | null {
  if (!isNum(eps) || !isNum(bvps) || eps <= 0 || bvps <= 0) return null;
  return Math.sqrt(22.5 * eps * bvps);
}

/** Peter Lynch's fair value at PEG = 1, with growth capped at 25%. */
export function lynchValue(eps: Num, growthPct: Num): number | null {
  if (!isNum(eps) || eps <= 0 || !isNum(growthPct) || growthPct <= 0) return null;
  return eps * Math.min(growthPct, 25);
}

export interface WaccResult {
  wacc: number;
  costEquity: number;
  weightEquity: number;
  weightDebt: number;
}

export function capmWacc(
  beta: Num, riskFree: number, erp: number, costDebt: number, taxRate: number,
  mcap: Num, debt: Num,
): WaccResult {
  const b = isNum(beta) ? beta : 1.0;
  const costEquity = riskFree + b * erp;
  const e = isNum(mcap) ? mcap : 0;
  const d = isNum(debt) ? debt : 0;
  const total = e + d;
  if (total <= 0) {
    return { wacc: costEquity, costEquity, weightEquity: 1, weightDebt: 0 };
  }
  const wE = e / total;
  const wD = d / total;
  return {
    wacc: wE * costEquity + wD * costDebt * (1 - taxRate),
    costEquity,
    weightEquity: wE,
    weightDebt: wD,
  };
}

export const BETA_BOUNDS = { low: 0.6, high: 2.5 };

/** The beta a discount rate is built on. A short price window can report a
 *  negative or near-zero beta, which puts the cost of equity below government
 *  bonds and makes almost any price look cheap, so it is held within bounds. */
export function valuationBeta(reported: Num): number {
  return isNum(reported) ? Math.min(Math.max(reported, BETA_BOUNDS.low), BETA_BOUNDS.high) : 1.0;
}

/** Default stage-1 growth: the median of the growth figures on hand, held to
 *  0-15% and to no more than 5 points above the multi-year revenue record, so
 *  one strong quarter cannot set five years of forecast. */
export function defaultGrowth(revenueGrowth: Num, earningsGrowth: Num, revenueCagr: Num): number {
  const candidates = [revenueGrowth, earningsGrowth, revenueCagr]
    .filter((x): x is number => isNum(x) && x > -0.5 && x < 1.5)
    .sort((a, b) => a - b);
  const mid = Math.floor(candidates.length / 2);
  const median = !candidates.length
    ? 0.05
    : candidates.length % 2
      ? candidates[mid]
      : (candidates[mid - 1] + candidates[mid]) / 2;
  const ceiling = isNum(revenueCagr) ? Math.min(0.15, Math.max(revenueCagr, 0) + 0.05) : 0.15;
  return Math.min(Math.max(median, 0), ceiling);
}

/** Effective tax rate from the latest income statement, clamped to a 0–40%
 *  band so a one-off credit cannot distort a whole valuation. */
export function effectiveTaxRate(pretax: Num, taxProvision: Num, fallback = 0.21): number {
  // A loss makes the ratio meaningless (a credit over a loss reads as tax paid).
  if (isNum(pretax) && pretax > 0 && isNum(taxProvision)) {
    return clamp(taxProvision / pretax, 0, 0.4);
  }
  return fallback;
}

/** After-tax cost of debt implied by the company's own interest bill, clamped
 *  to a plausible band. */
export function impliedCostOfDebt(interestExpense: Num, totalDebt: Num, fallback = 0.05): number {
  if (isNum(interestExpense) && isNum(totalDebt) && totalDebt) {
    return clamp(Math.abs(interestExpense) / totalDebt, 0.005, 0.2);
  }
  return fallback;
}

/** Cost of debt from the latest year that discloses interest, against the debt
 *  of that same year rather than of whichever year is most recent. */
export function costOfDebt(inc: Statement, bs: Statement): number {
  const interest = seriesWithPeriods(inc, "Interest Expense");
  const period = interest.periods.at(-1);
  const debt = period ? alignTo(bs, [period], "Total Debt")?.[0] : null;
  return impliedCostOfDebt(interest.values.at(-1), debt ?? last(bs, "Total Debt"));
}
