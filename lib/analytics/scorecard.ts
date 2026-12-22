// The composite screen, the earnings-quality checklist, and the derived inputs
// both share. Computed once per company from already-fetched statements.

import {
  isNum, safeDiv, cagr, asPct, ratio, num as formatNum, pickNum, deAsRatio, clamp, fmtDate, NA, type Num,
} from "@/lib/format";
import { alignTo, col, last, lastPair, rowAt, seriesWithPeriods, isEmpty, yearsBetween } from "@/lib/data/frame";
import { altmanZ, piotroskiF, type PiotroskiTest } from "@/lib/analytics/scoring";
import type { Company } from "@/lib/data/types";

/** Maps a metric onto 0-100. `lo` scores 0 and `hi` scores 100; passing
 *  lo > hi expresses a lower-is-better metric. */
export function scale(v: Num, lo: number, hi: number): number | null {
  if (!isNum(v)) return null;
  if (lo === hi) return 50;
  return clamp(((v - lo) / (hi - lo)) * 100, 0, 100);
}

export interface Driver {
  label: string;
  display: string;
  score: number | null;
}

export interface Pillar {
  name: string;
  weight: number;
  drivers: Driver[];
  score: number | null;
}

function pillar(name: string, weight: number, drivers: Driver[]): Pillar {
  const scored = drivers.map((d) => d.score).filter(isNum) as number[];
  return {
    name,
    weight,
    drivers,
    score: scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null,
  };
}

const SCORE_BANDS: [number, string, string][] = [
  [80, "Exceptional", "Screens strongly on nearly every pillar measured here."],
  [65, "Strong", "Screens well overall, with one or two softer pillars."],
  [50, "Solid", "A balanced profile: clear strengths offset by clear weaknesses."],
  [35, "Mixed", "More weak pillars than strong ones on these measures."],
  [0, "Fragile", "Weak across most pillars measured here; treat with care."],
];

export interface Extras {
  revCagr?: number | null;
  fcfCagr?: number | null;
  cashConversion?: number | null;
  accruals?: number | null;
  interestCover?: number | null;
  /** Set when interest was last disclosed in an earlier year than the latest. */
  interestCoverPeriod?: string | null;
  gmDelta?: number | null;
  receivableGap?: number | null;
  dilution?: number | null;
  zScore?: number | null;
  fScore?: number | null;
  fTests?: PiotroskiTest[];
  rangePos?: number | null;
  vsSma200?: number | null;
}

/** Banks fund themselves with the things other companies call debt, so free cash flow, EBITDA and liquidity ratios do not describe them. */
export function isBank(co: Pick<Company, "industry">): boolean {
  return /\bbank/i.test(co.industry);
}

/** Derived inputs shared by the scorecard, the quality checklist and the
 *  executive summary. */
export function computeExtras(co: Company): Extras {
  const e: Extras = {};
  const { inc, bs, cf } = co.annual;
  const info = co.info;

  const compound = (s: { periods: string[]; values: number[] }): number | null =>
    s.values.length >= 2
      ? cagr(s.values[0], s.values[s.values.length - 1], yearsBetween(s.periods[0], s.periods[s.periods.length - 1]))
      : null;
  const rev = seriesWithPeriods(inc, "Total Revenue");
  e.revCagr = compound(rev);
  e.fcfCagr = compound(seriesWithPeriods(cf, "Free Cash Flow"));

  const ni = last(inc, "Net Income");
  const ocf = last(cf, "Operating Cash Flow");
  // A bank's operating cash flow is mostly deposits and trading balances moving
  // in and out, so the cash-based tests say nothing about its earnings.
  const bank = isBank(co);
  if (!bank) {
    e.cashConversion = isNum(ni) && ni > 0 ? safeDiv(ocf, ni) : null;
    const ta = last(bs, "Total Assets");
    if (isNum(ni) && isNum(ocf) && isNum(ta) && ta !== 0) e.accruals = (ni - ocf) / ta;

    // Signed on purpose: a company with an operating loss does not cover its
    // interest at all, however large the loss.
    const pair = lastPair(inc, ["EBIT", "Operating Income"], ["Interest Expense"]);
    if (pair && pair.b !== 0) {
      e.interestCover = pair.a / Math.abs(pair.b);
      e.interestCoverPeriod = pair.latest ? null : pair.period;
    }
  }

  const gross = col(inc, "Gross Profit");
  const revCol = col(inc, "Total Revenue");
  if (gross && revCol) {
    const gm = gross
      .map((g, i) => safeDiv(g, revCol[i]))
      .filter(isNum) as number[];
    if (gm.length >= 2) e.gmDelta = gm[gm.length - 1] - gm[gm.length - 2];
  }

  // The last two years of each line, matched by date.
  const growth = (series: (number | null)[] | null): number | null => {
    const now = series?.at(-1);
    const before = series?.at(-2);
    return isNum(now) && isNum(before) && before > 0 ? now / before - 1 : null;
  };
  const revG = growth(revCol);
  const arG = growth(alignTo(bs, inc.periods, "Accounts Receivable"));
  if (isNum(revG) && isNum(arG)) e.receivableGap = arG - revG;

  // Outstanding shares rather than issued ones, so buybacks held in treasury
  // count.
  e.dilution = growth(col(bs, "Ordinary Shares Number")) ?? growth(col(bs, "Share Issued"));

  if (!isEmpty(bs) && !isEmpty(inc)) {
    // Periods present in both statements, so no test compares different years.
    const shared = inc.periods.filter((p) => bs.periods.includes(p));
    const row = (s: typeof inc, p: string | undefined) => (p ? rowAt(s, s.periods.indexOf(p)) : {});
    const now = shared.at(-1);
    const before = shared.at(-2);
    e.zScore = now ? altmanZ(row(bs, now), row(inc, now), co.marketCap) : null;
    if (now && before && !bank && cf.periods.includes(now)) {
      const f = piotroskiF(row(bs, now), row(inc, now), row(cf, now), row(bs, before), row(inc, before));
      e.fScore = f.score;
      e.fTests = f.tests;
    }
  }

  const hi = pickNum(info, "fiftyTwoWeekHigh");
  const lo = pickNum(info, "fiftyTwoWeekLow");
  if (isNum(hi) && isNum(lo) && hi > lo && isNum(co.price)) {
    e.rangePos = clamp((co.price - lo) / (hi - lo), 0, 1);
  }
  const sma200 = pickNum(info, "twoHundredDayAverage");
  if (isNum(sma200) && sma200 && isNum(co.price)) e.vsSma200 = co.price / sma200 - 1;

  return e;
}

export interface Scorecard {
  total: number | null;
  band: string;
  blurb: string;
  pillars: Pillar[];
  coverage: number;
  totalDrivers: number;
}

/** Net debt over EBITDA, or null where the ratio has no meaning: against a loss
 *  it turns negative and would score as if the company were debt-free. */
export function leverageMultiple(co: Company): number | null {
  const ebitda = pickNum(co.info, "ebitda");
  return !isBank(co) && isNum(ebitda) && ebitda > 0 ? co.netDebt / ebitda : null;
}

/** A transparent composite: five weighted pillars, each an average of the
 *  sub-metrics that could actually be computed. Missing inputs are skipped and
 *  the weights renormalise, so a thinly reported company is not punished for
 *  gaps in the data feed. */
export function buildScorecard(co: Company, extras: Extras): Scorecard {
  const i = co.info;
  const n = (k: string) => pickNum(i, k);
  const asPercentPoints = (v: Num) => (isNum(v) ? v * 100 : null);

  const bank = isBank(co);
  const fcfYield = bank ? null : safeDiv(co.baseFcf, co.marketCap);
  const netDebtMultiple = leverageMultiple(co);
  const evEbitda = bank ? null : n("enterpriseToEbitda");
  const pe = n("trailingPE");
  const peg = pickNum(i, "pegRatio", "trailingPegRatio");

  const pillars: Pillar[] = [
    pillar("Valuation", 0.25, [
      { label: "FCF yield", display: asPct(fcfYield), score: scale(asPercentPoints(fcfYield), 0, 8) },
      {
        label: "Trailing P/E",
        display: ratio(pe),
        // A negative P/E is not "cheap": loss-making earnings score near the
        // floor rather than off the top of the scale.
        score: isNum(pe) ? (pe > 0 ? scale(pe, 45, 10) : 10) : null,
      },
      { label: "PEG", display: ratio(peg), score: isNum(peg) && peg > 0 ? scale(peg, 3.0, 0.8) : null },
      { label: "EV/EBITDA", display: ratio(evEbitda), score: isNum(evEbitda) ? (evEbitda > 0 ? scale(evEbitda, 25, 6) : 10) : null },
    ]),
    pillar("Profitability", 0.2, [
      { label: "Return on equity", display: asPct(n("returnOnEquity")), score: scale(asPercentPoints(n("returnOnEquity")), 0, 25) },
      { label: "Return on assets", display: asPct(n("returnOnAssets")), score: scale(asPercentPoints(n("returnOnAssets")), 0, 12) },
      { label: "Operating margin", display: asPct(n("operatingMargins")), score: scale(asPercentPoints(n("operatingMargins")), 0, 30) },
      { label: "Net margin", display: asPct(n("profitMargins")), score: scale(asPercentPoints(n("profitMargins")), 0, 20) },
    ]),
    pillar("Financial health", 0.2, [
      { label: "Current ratio", display: ratio(n("currentRatio")), score: scale(n("currentRatio"), 0.8, 2.5) },
      { label: "Debt / equity", display: ratio(deAsRatio(n("debtToEquity"))), score: scale(deAsRatio(n("debtToEquity")), 2.5, 0.2) },
      {
        label: "Net debt / EBITDA",
        display: ratio(netDebtMultiple),
        score: scale(netDebtMultiple, 4.0, 0.0),
      },
      { label: "Altman Z", display: ratio(extras.zScore, 2, ""), score: scale(extras.zScore, 1.1, 3.5) },
      { label: "Interest cover", display: ratio(extras.interestCover), score: scale(extras.interestCover, 1.0, 12.0) },
    ]),
    pillar("Growth", 0.2, [
      { label: "Revenue CAGR", display: asPct(extras.revCagr), score: scale(asPercentPoints(extras.revCagr), 0, 20) },
      { label: "Earnings growth", display: asPct(n("earningsGrowth")), score: scale(asPercentPoints(n("earningsGrowth")), -10, 25) },
      { label: "FCF CAGR", display: asPct(bank ? null : extras.fcfCagr), score: bank ? null : scale(asPercentPoints(extras.fcfCagr), -5, 15) },
    ]),
    pillar("Momentum & quality", 0.15, [
      {
        label: "Piotroski F",
        display: isNum(extras.fScore) ? `${extras.fScore}/9` : NA,
        score: scale(extras.fScore, 2, 8),
      },
      { label: "Price vs 200-day", display: asPct(extras.vsSma200, 1, true), score: scale(asPercentPoints(extras.vsSma200), -25, 25) },
      { label: "52-week position", display: asPct(extras.rangePos), score: scale(asPercentPoints(extras.rangePos), 0, 100) },
      { label: "Cash conversion", display: ratio(extras.cashConversion), score: scale(extras.cashConversion, 0.5, 1.5) },
    ]),
  ];

  const scored = pillars.filter((p) => isNum(p.score));
  const wsum = scored.reduce((a, p) => a + p.weight, 0);
  const total = wsum ? scored.reduce((a, p) => a + (p.score as number) * p.weight, 0) / wsum : null;

  let band = "Not enough data";
  let blurb = "Too many inputs are missing to score this company.";
  if (isNum(total)) {
    for (const [cut, b, text] of SCORE_BANDS) {
      if (total >= cut) {
        band = b;
        blurb = text;
        break;
      }
    }
  }

  return {
    total,
    band,
    blurb,
    pillars,
    coverage: pillars.reduce((a, p) => a + p.drivers.filter((d) => isNum(d.score)).length, 0),
    totalDrivers: pillars.reduce((a, p) => a + p.drivers.length, 0),
  };
}

export type FlagState = "pass" | "warn" | "fail" | "na";

export interface QualityFlag {
  label: string;
  state: FlagState;
  value: string;
  detail: string;
}

/** A short earnings-quality checklist. Each row states the test, the measured
 *  value, and what a failure would imply — so the conclusion is auditable
 *  rather than asserted. */
export function qualityFlags(co: Company, extras: Extras): QualityFlag[] {
  const out: QualityFlag[] = [];
  const add = (label: string, state: FlagState, value: string, detail: string) =>
    out.push({ label, state, value, detail });

  const band = (v: Num, pass: number, warn: number, higherBetter = true): FlagState => {
    if (!isNum(v)) return "na";
    if (higherBetter) return v >= pass ? "pass" : v >= warn ? "warn" : "fail";
    return v <= pass ? "pass" : v <= warn ? "warn" : "fail";
  };

  const cc = extras.cashConversion;
  add("Cash conversion", band(cc, 1, 0.8), ratio(cc),
    "Operating cash flow versus net income. Below 1.0 for several years suggests profit is not turning into cash.");

  const acc = extras.accruals;
  add("Accruals ratio", band(acc, 0.05, 0.1, false), asPct(acc),
    "(Net income minus operating cash flow) over total assets. High accruals often precede earnings disappointments.");

  const dil = extras.dilution;
  add("Share count", band(dil, 0.005, 0.03, false), asPct(dil, 1, true),
    "Year-on-year change in shares issued. Persistent growth dilutes existing holders' claim on earnings.");

  const gm = extras.gmDelta;
  add("Gross margin trend", !isNum(gm) ? "na" : gm >= 0 ? "pass" : gm > -0.02 ? "warn" : "fail",
    asPct(gm, 1, true),
    "Change in gross margin versus the prior year. Sustained erosion points to pricing or input-cost pressure.");

  const ic = extras.interestCover;
  add("Interest cover", band(ic, 5, 2), ratio(ic),
    "Operating profit over interest expense. Below about 2x leaves little room if earnings fall." +
      (extras.interestCoverPeriod ? ` Interest was last disclosed separately for the year to ${fmtDate(extras.interestCoverPeriod)}.` : ""));

  const nde = leverageMultiple(co);
  add("Net debt / EBITDA", band(nde, 2, 3.5, false), ratio(nde),
    "Leverage relative to cash earnings. Above roughly 3.5x is where refinancing risk starts to matter.");

  const fcf = isBank(co) ? null : co.baseFcf;
  add("Free cash flow", !isNum(fcf) ? "na" : fcf > 0 ? "pass" : "fail", formatNum(fcf),
    "Cash left after capital spending. Negative FCF means growth is currently funded by debt or share issuance.");

  const rr = extras.receivableGap;
  add("Receivables vs revenue", band(rr, 0.05, 0.15, false), asPct(rr, 1, true),
    "Receivables growing materially faster than revenue can signal looser credit terms pulling sales forward.");

  return out;
}
