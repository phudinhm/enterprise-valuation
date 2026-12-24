// Checks the ported engines against values computed by hand, so a refactor that
// changes a formula fails loudly rather than quietly returning a different
// number. Run with: npm run verify
//
// Every expected figure below is derived from the model's own definition, not
// from a previous run of this code.

import { dcf, impliedGrowth, grahamNumber, lynchValue, capmWacc, effectiveTaxRate, impliedCostOfDebt, toFcff, tornado, fairValueOf, justifiedPb } from "@/lib/analytics/valuation";
import { altmanZ, piotroskiF } from "@/lib/analytics/scoring";
import { xirr, twrr, twrIndex, simulatePosition, effectivePositions } from "@/lib/analytics/portfolio";
import { normPpf, riskStats, dailyReturns, drawdownSeries, simulatePaths, correlationMatrix, histogram } from "@/lib/analytics/risk";
import { enrich, sma, ema, rsi } from "@/lib/analytics/indicators";
import { buildForecast, detectShocks } from "@/lib/analytics/forecast";
import { buildScorecard, computeExtras, isLender, leverage, leverageMultiple, scale } from "@/lib/analytics/scorecard";
import {
  alignTo, lastPair, lineGrowth, median, pctChange, quantile, stdev, toDisplay, ttmFromQuarters, yearLabels,
  type Statement, type Statements,
} from "@/lib/data/frame";
import { deriveLines, dropSparse, shareDates, supplementStatement } from "@/lib/data/merge";
import { statementsFromFacts, type CompanyFacts, type FactEntry } from "@/lib/data/sec";
import { finishStatements } from "@/lib/data/company";
import { accountsToQuoteCurrency, majorUnit, pricesToMajorUnit } from "@/lib/data/currency";
import type { Company } from "@/lib/data/types";
import { money, pct, asPct, ratio, dividendYield, deAsRatio, safeDiv, cagr, monogram } from "@/lib/format";
import { stooqSymbol } from "@/lib/data/stooq";
import { countryPremium } from "@/lib/analytics/country";
import { defaultGrowth, valuationBeta } from "@/lib/analytics/valuation";
import { markdownToHtml } from "@/components/ui/markdown";

let failures = 0;
let checks = 0;

function ok(name: string, condition: boolean, detail = "") {
  checks++;
  if (!condition) {
    failures++;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function near(name: string, actual: number | null | undefined, expected: number, tol = 1e-6) {
  const good = typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= tol;
  ok(name, good, `expected ${expected}, got ${actual}`);
}

function eq(name: string, actual: unknown, expected: unknown) {
  ok(name, Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log("Formatting");
eq("money scales to billions", money(1_234_000_000), "$1.23B");
eq("money keeps the sign outside the symbol", money(-4_500_000), "-$4.50M");
eq("money returns the placeholder for a gap", money(null), "—");
eq("pct signs only when asked", pct(12.34), "12.3%");
eq("pct signed shows a plus", pct(12.34, 1, true), "+12.3%");
eq("pct signed shows a minus", pct(-12.34, 1, true), "-12.3%");
eq("asPct converts a fraction", asPct(0.1234), "12.3%");
eq("ratio appends the multiple suffix", ratio(1.5), "1.50x");
eq("monogram takes two initials", monogram("Berkshire Hathaway Inc"), "BH");
near("safeDiv divides", safeDiv(10, 4), 2.5);
eq("safeDiv refuses a zero denominator", safeDiv(10, 0), null);
near("cagr over three years", cagr(100, 133.1, 3), 0.1, 1e-9);
eq("cagr refuses a negative start", cagr(-100, 50, 3), null);

// debtToEquity arrives as a percentage; anything above 5 must be scaled.
near("deAsRatio scales a percentage", deAsRatio(154), 1.54);
// The provider reports debt to equity as a percentage at every size.
near("deAsRatio scales a small percentage too", deAsRatio(4), 0.04);
near("deAsRatio reads a small figure as a percentage too", deAsRatio(1.99), 0.0199);

// Yield is derived from the rate first, because the reported field has meant
// both a fraction and a percentage across upstream versions.
near("dividendYield derives from rate and price", dividendYield({ dividendRate: 4 }, 100), 0.04);
near("dividendYield rescales a percentage-shaped field", dividendYield({ dividendYield: 4.4 }, 100), 0.044);
eq("dividendYield rejects an implausible value", dividendYield({ dividendYield: 90 }, 100), null);

console.log("Valuation");
// A flat, no-growth perpetuity: 10 years of 100 at a 10% discount and zero
// terminal growth. PV of the explicit flows is 100 * annuity(10, 10%), and the
// terminal value is 100/0.10 discounted ten years.
{
  const r = dcf(100, 0, 5, 0, 0.1, 0, 0, 1, 5);
  const annuity = (1 - Math.pow(1.1, -10)) / 0.1;
  near("DCF explicit leg is an annuity", r!.pvExplicit, 100 * annuity, 1e-6);
  near("DCF terminal leg is Gordon-discounted", r!.pvTerminal, (100 / 0.1) / Math.pow(1.1, 10), 1e-6);
  near("DCF enterprise value adds the legs", r!.enterpriseValue, r!.pvExplicit + r!.pvTerminal, 1e-9);
  near("DCF terminal share", r!.terminalShare!, r!.pvTerminal / r!.enterpriseValue, 1e-12);
}
{
  // Net debt is subtracted from enterprise value, then divided by the shares.
  const r = dcf(100, 0, 5, 0, 0.1, 0, 500, 10, 5);
  near("DCF equity value nets off debt", r!.equityValue, r!.enterpriseValue - 500, 1e-9);
  near("DCF fair value is per share", r!.fairValue, (r!.enterpriseValue - 500) / 10, 1e-9);
}
{
  // A discount rate at or below terminal growth implies infinite value; the
  // model lifts the rate rather than returning nonsense.
  const r = dcf(100, 0.05, 5, 0.03, 0.02, 0.03, 0, 1);
  ok("DCF keeps the Gordon denominator positive", r !== null && r.waccUsed > 0.03, `wacc used ${r?.waccUsed}`);
}
eq("DCF refuses a zero share count", dcf(100, 0.05, 5, 0.03, 0.09, 0.02, 0, 0), null);

{
  // A reverse DCF must recover the growth rate that produced a given price.
  const truth = 0.11;
  const r = dcf(1000, truth, 5, (truth + 0.02) / 2, 0.09, 0.02, 2000, 100);
  const recovered = impliedGrowth(r!.fairValue, 1000, 5, (truth + 0.02) / 2, 0.09, 0.02, 2000, 100);
  near("reverse DCF recovers the growth that made the price", recovered, truth, 1e-4);
}

near("Graham number", grahamNumber(4, 20), Math.sqrt(22.5 * 4 * 20), 1e-9);
eq("Graham number refuses negative earnings", grahamNumber(-1, 20), null);
near("Lynch value at PEG 1", lynchValue(5, 12), 60);
near("Lynch value caps growth at 25", lynchValue(5, 40), 125);

{
  // CAPM: cost of equity is rf + beta * erp; the blend weights by market value.
  const { wacc, costEquity, weightEquity, weightDebt } = capmWacc(1.2, 0.04, 0.05, 0.06, 0.25, 800, 200);
  near("CAPM cost of equity", costEquity, 0.04 + 1.2 * 0.05, 1e-12);
  near("CAPM equity weight", weightEquity, 0.8, 1e-12);
  near("CAPM debt weight", weightDebt, 0.2, 1e-12);
  near("CAPM blended WACC", wacc, 0.8 * 0.1 + 0.2 * 0.06 * 0.75, 1e-12);
}
near("effective tax rate from the statements", effectiveTaxRate(1000, 210), 0.21);
near("effective tax rate is clamped at 40%", effectiveTaxRate(100, 90), 0.4);
near("effective tax rate floors at zero", effectiveTaxRate(100, -50), 0);
near("cost of debt from the interest bill", impliedCostOfDebt(50, 1000), 0.05);
near("cost of debt is clamped", impliedCostOfDebt(500, 1000), 0.2);

console.log("Scoring");
{
  // Altman Z on figures where every term is easy to check by hand.
  const bs = {
    "Total Assets": 1000, "Total Liabilities Net Minority Interest": 400,
    "Current Assets": 300, "Current Liabilities": 100, "Retained Earnings": 200,
  };
  const inc = { EBIT: 150, "Total Revenue": 900 };
  const expected = 1.2 * 0.2 + 1.4 * 0.2 + 3.3 * 0.15 + 0.6 * (2000 / 400) + 1.0 * 0.9;
  near("Altman Z", altmanZ(bs, inc, 2000), expected, 1e-9);
  eq("Altman Z declines to guess without a market cap", altmanZ(bs, inc, null), null);
  eq("Altman Z declines on a zero asset base", altmanZ({ ...bs, "Total Assets": 0 }, inc, 2000), null);
}
{
  // A company that passes all nine tests.
  const bs = { "Total Assets": 1000, "Long Term Debt": 50, "Current Assets": 400, "Current Liabilities": 100, "Share Issued": 90 };
  const bsPrev = { "Total Assets": 900, "Long Term Debt": 80, "Current Assets": 300, "Current Liabilities": 120, "Share Issued": 100 };
  const inc = { "Net Income": 120, "Gross Profit": 400, "Total Revenue": 900 };
  const incPrev = { "Net Income": 90, "Gross Profit": 300, "Total Revenue": 800 };
  const cf = { "Operating Cash Flow": 200 };
  const { score, tests } = piotroskiF(bs, inc, cf, bsPrev, incPrev);
  eq("Piotroski returns nine tests", tests.length, 9);
  eq("Piotroski scores a clean company nine", score, 9);
}
{
  // And one that fails everything it can.
  const bs = { "Total Assets": 1000, "Long Term Debt": 200, "Current Assets": 100, "Current Liabilities": 200, "Share Issued": 120 };
  const bsPrev = { "Total Assets": 800, "Long Term Debt": 100, "Current Assets": 200, "Current Liabilities": 100, "Share Issued": 100 };
  const inc = { "Net Income": -50, "Gross Profit": 100, "Total Revenue": 500 };
  const incPrev = { "Net Income": 100, "Gross Profit": 300, "Total Revenue": 700 };
  const cf = { "Operating Cash Flow": -80 };
  eq("Piotroski scores a failing company zero", piotroskiF(bs, inc, cf, bsPrev, incPrev).score, 0);
}

console.log("Scorecard scale");
near("scale maps the low anchor to zero", scale(0, 0, 8), 0);
near("scale maps the high anchor to a hundred", scale(8, 0, 8), 100);
near("scale is linear in between", scale(4, 0, 8), 50);
// Passing lo > hi expresses a lower-is-better metric.
near("scale inverts when lo exceeds hi", scale(10, 45, 10), 100);
near("scale clamps beyond the anchors", scale(99, 0, 8), 100);
eq("scale returns null for a gap", scale(null, 0, 8), null);

console.log("Portfolio returns");
{
  // 1000 out, 1100 back exactly a year later, is 10%.
  const r = xirr([
    { date: "2023-01-01", amount: -1000 },
    { date: "2024-01-01", amount: 1100 },
  ]);
  near("XIRR on a one-year round trip", r, 0.1, 1e-4);
}
eq("XIRR refuses same-signed flows", xirr([{ date: "2023-01-01", amount: -100 }, { date: "2024-01-01", amount: -50 }]), null);
{
  // Time-weighted return removes the contribution before measuring the day.
  // Day 1: 100 -> 110 is +10%. Day 2: 110 plus 50 in, ending 176, so the
  // assets went (176 - 50)/110 - 1 = +14.545%.
  const r = twrr([100, 110, 176], [0, 0, 50]);
  near("TWRR chains returns net of flows", r!, 1.1 * (126 / 110) - 1, 1e-9);
}
{
  const sim = simulatePosition(["2024-01-02", "2024-01-03", "2024-02-01"], [10, 11, 12], 1000, 500);
  eq("simulatePosition counts both contributions", sim!.totalInvested, 1500);
  // 100 shares at 10, then 500/12 more on the first day of the new month.
  near("simulatePosition values the position", sim!.value[2], (100 + 500 / 12) * 12, 1e-9);
}
near("effective positions of an equal-weight four", effectivePositions([0.25, 0.25, 0.25, 0.25]), 4, 1e-12);
near("effective positions of a concentrated book", effectivePositions([0.9, 0.1]), 1 / 0.82, 1e-12);

{
  // 100 grows 10%, then 110 of new money arrives on a flat day.
  const index = twrIndex([100, 110, 220], [100, 0, 110]);
  near("new money does not move the performance index", index[2], 110, 1e-9);
  near("the index ends at the time-weighted return", twrr([100, 110, 220], [100, 0, 110])!, 0.1, 1e-12);
}

console.log("Risk");
near("normPpf at the median", normPpf(0.5), 0, 1e-9);
near("normPpf at the 5% tail", normPpf(0.05), -1.6448536, 1e-5);
near("normPpf scales with mean and sd", normPpf(0.05, 0.1, 2), 0.1 + 2 * -1.6448536, 1e-4);
{
  const closes = [100, 110, 99, 108];
  const rets = dailyReturns(closes);
  near("daily returns are period-on-period", rets[0], 0.1, 1e-12);
  near("daily returns handle a fall", rets[1], 99 / 110 - 1, 1e-12);
  const dd = drawdownSeries(closes);
  // The trough is 99 against a running peak of 110.
  near("drawdown measures against the running peak", Math.min(...dd), 99 / 110 - 1, 1e-12);
}
{
  const closes = Array.from({ length: 300 }, (_, i) => 100 * Math.exp(0.0003 * i));
  const r = riskStats(closes);
  ok("risk stats produce a volatility", typeof r?.vol === "number");
  ok("a monotonic series has no drawdown", Math.abs(r!.maxDrawdown!) < 1e-9, `got ${r!.maxDrawdown}`);
}
{
  // The same seed must reproduce the same simulation exactly.
  const a = simulatePaths(100, 0.0004, 0.012, 30, 400, 7);
  const b = simulatePaths(100, 0.0004, 0.012, 30, 400, 7);
  const c = simulatePaths(100, 0.0004, 0.012, 30, 400, 8);
  eq("a fixed seed is reproducible", a.p50, b.p50);
  ok("a different seed gives a different path", JSON.stringify(a.p50) !== JSON.stringify(c.p50));
  ok("percentile bands are ordered", a.p5.every((v, i) => v <= a.p25[i] && a.p25[i] <= a.p50[i] && a.p50[i] <= a.p75[i] && a.p75[i] <= a.p95[i]));
  eq("one terminal value per path", a.finals.length, 400);
}
{
  const m = correlationMatrix({ a: [1, 2, 3, 4], b: [2, 4, 6, 8], c: [4, 3, 2, 1] });
  near("a series correlates perfectly with itself", m.matrix[0][0], 1, 1e-9);
  near("a scaled copy correlates perfectly", m.matrix[0][1], 1, 1e-9);
  near("a mirrored series correlates negatively", m.matrix[0][2], -1, 1e-9);
}
{
  const h = histogram([1, 1, 2, 9], 4);
  eq("histogram bins sum to the sample", h.counts.reduce((a, b) => a + b, 0), 4);
}

console.log("Indicators");
eq("SMA is null before the window fills", sma([1, 2, 3, 4], 3)[1], null);
near("SMA over three periods", sma([1, 2, 3, 4], 3)[2]!, 2);
near("SMA rolls forward", sma([1, 2, 3, 4], 3)[3]!, 3);
{
  // With adjust=false the first EMA value is the first observation.
  const e = ema([10, 20], 3);
  near("EMA seeds on the first observation", e[0]!, 10);
  near("EMA weights by 2/(span+1)", e[1]!, 0.5 * 20 + 0.5 * 10, 1e-12);
}
{
  // Fourteen straight gains must pin RSI at 100 — there is no loss to divide by.
  const rising = Array.from({ length: 20 }, (_, i) => 100 + i);
  const r = rsi(rising, 14);
  near("RSI of an unbroken advance", r[19]!, 100, 1e-9);
}
{
  const bars = Array.from({ length: 250 }, (_, i) => ({
    date: `2024-01-${String((i % 28) + 1).padStart(2, "0")}`,
    open: 100 + i, high: 102 + i, low: 99 + i, close: 100 + i, volume: 1000,
  }));
  const e = enrich(bars);
  ok("enrich produces a 200-day average once there is history", typeof e.sma200[249] === "number");
  ok("Bollinger bands straddle the mean", (e.bbUpper[249] as number) > (e.sma20[249] as number));
  // True range on a steady +1 per day series: high-low is 3, the gap to
  // yesterday's close is 2, so the range is 3.
  near("ATR reflects the true range", e.atr[249]!, 3, 1e-9);
}

console.log("Forecast");
{
  // A perfectly log-linear series must project its own continuation, with an
  // R-squared of one.
  const n = 120;
  const dates = Array.from({ length: n }, (_, i) => new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10));
  const closes = Array.from({ length: n }, (_, i) => 100 * Math.exp(0.001 * i));
  const f = buildForecast(dates, closes, 10);
  ok("forecast returns the requested horizon", f?.points.length === 10);
  near("a log-linear series is explained perfectly", f!.rSquared!, 1, 1e-9);
  near("the trend continues the series", f!.points[0].trend, 100 * Math.exp(0.001 * n), 1e-6);
  ok("the trend band brackets the trend", f!.points[9].trendLow <= f!.points[9].trend && f!.points[9].trend <= f!.points[9].trendHigh);
  ok("the random-walk band widens with the horizon",
    f!.points[9].rwHigh - f!.points[9].rwLow > f!.points[0].rwHigh - f!.points[0].rwLow);
}
{
  // One implausible day in an otherwise calm series is the outlier.
  const n = 100;
  const dates = Array.from({ length: n }, (_, i) => new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10));
  const closes = Array.from({ length: n }, (_, i) => 100 + (i % 2 === 0 ? 0.1 : -0.1));
  closes[60] = 130;
  const shocks = detectShocks(dates, closes, 2.5, 8);
  ok("the shock is detected", shocks.some((s) => s.date === dates[60]), JSON.stringify(shocks.map((s) => s.date)));
}

console.log("Statement frame");
{
  const q = {
    periods: ["2024-03-31", "2024-06-30", "2024-09-30", "2024-12-31", "2025-03-31"],
    rows: { "Total Revenue": [10, 20, 30, 40, 50], Gap: [1, null, null, null, null] },
  };
  const ttm = ttmFromQuarters(q);
  eq("TTM keeps the latest quarter end", ttm.periods, ["2025-03-31"]);
  eq("TTM sums the last four quarters", ttm.rows["Total Revenue"], [140]);
  eq("TTM reports nothing where nothing was reported", ttm.rows.Gap, [null]);
}
{
  // Share counts must not be multiplied by an FX rate.
  const s = { periods: ["2024-12-31"], rows: { "Total Revenue": [100], "Share Issued": [50] } };
  const d = toDisplay(s, 2);
  eq("FX converts monetary lines", d.rows["Total Revenue"], [200]);
  eq("FX leaves share counts alone", d.rows["Share Issued"], [50]);
}
{
  const eps = { periods: ["2024-12-31"], rows: { "Diluted EPS": [3] } };
  eq("FX converts earnings per share", toDisplay(eps, 2).rows["Diluted EPS"], [6]);

  const gap = { periods: ["2024-12-31", "2025-03-31", "2025-06-30", "2025-12-31"], rows: { "Total Revenue": [1, 1, 1, 1] } };
  eq("TTM refuses quarters that are not consecutive", ttmFromQuarters(gap).periods, []);
  const three = { periods: ["2025-03-31", "2025-06-30", "2025-09-30"], rows: { "Total Revenue": [1, 1, 1] } };
  eq("TTM refuses fewer than four quarters", ttmFromQuarters(three).periods, []);
  const shares = {
    periods: ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"],
    rows: { "Diluted Average Shares": [100, 102, 104, 106] },
  };
  eq("TTM averages share counts", ttmFromQuarters(shares).rows["Diluted Average Shares"], [103]);

  near("growth of a positive line", lineGrowth("Net Income", 120, 100)!, 0.2, 1e-12);
  eq("growth from a loss is not a percentage", lineGrowth("Net Income", 50, -100), null);
  near("growth of an outflow is the outflow growing", lineGrowth("Capital Expenditure", -12, -10)!, 0.2, 1e-12);

  const inc = { periods: ["2023-12-31", "2024-12-31"], rows: { EBIT: [100, 200], "Interest Expense": [10, null] } };
  eq("a ratio uses the latest year reporting both sides", lastPair(inc, ["EBIT"], ["Interest Expense"]),
    { a: 100, b: 10, period: "2023-12-31", latest: false });
  eq("lines align by date, not position", alignTo(inc, ["2024-12-31", "2025-12-31"], "EBIT"), [200, null]);
}
near("median of an odd sample", median([3, 1, 2])!, 2);
near("median of an even sample", median([4, 1, 2, 3])!, 2.5);
near("quantile interpolates", quantile([1, 2, 3, 4], 0.5)!, 2.5);
near("sample standard deviation", stdev([2, 4, 4, 4, 5, 5, 7, 9], 1)!, Math.sqrt(32 / 7), 1e-12);
eq("pctChange has no first value", pctChange([100, 110])[0], null);
near("pctChange is period-on-period", pctChange([100, 110])[1]!, 0.1, 1e-12);
eq("year labels use the fiscal year", yearLabels(["2024-09-28"]), ["FY2024"]);
eq("quarterly labels name the month", yearLabels(["2024-09-28"], "Quarterly"), ["Sep 2024"]);

console.log("Regressions");
{
  // A missing quarter must not produce a three-quarter "year".
  const gap = {
    periods: ["2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-09-30"],
    rows: { "Total Revenue": [1, 2, 3, 4, 5] },
  };
  eq("TTM refuses a window with a missing quarter", ttmFromQuarters(gap).periods, []);
  const full = {
    periods: ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"],
    rows: { "Basic Average Shares": [10, 10, 11, 12], "Operating Cash Flow": [1, null, 1, 1] },
  };
  eq("TTM averages the share count rather than summing it", ttmFromQuarters(full).rows["Basic Average Shares"], [10.75]);
  const cash = ttmFromQuarters({ periods: full.periods, rows: { "End Cash Position": [5, 6, 7, 8], "Beginning Cash Position": [4, 5, 6, 7] } });
  eq("TTM keeps cash balances as levels", [cash.rows["Beginning Cash Position"], cash.rows["End Cash Position"]], [[4], [8]]);
  eq("TTM does not total a line with a hole in it", ttmFromQuarters(full).rows["Operating Cash Flow"], [null]);
}
{
  eq("a loss maker with debt is not negative leverage", leverage(100, -5).state, "no earnings");
  eq("net cash is recognised", leverage(-100, -5).state, "net cash");
  const bank = { sector: "Financial Services", industry: "Banks—Regional", info: { ebitda: 5 } } as unknown as Company;
  const network = { sector: "Financial Services", industry: "Credit Services", info: { ebitda: 5 } } as unknown as Company;
  ok("a bank is treated as a lender", isLender(bank));
  ok("a payment network is not", !isLender(network));
  near("a fall from the first price is a drawdown", Math.min(...drawdownSeries([100, 80, 90])), -0.2);
  near("a tax credit on a loss uses the fallback rate", effectiveTaxRate(-100, -20), 0.21);
}
{
  near("FCFF adds back after-tax interest and deducts stock pay", toFcff(100, 10, 0.2, 5), 103);
  near("justified P/B is (ROE - g) / (Ke - g)", justifiedPb(0.15, 0.1, 0.03)!, 0.12 / 0.07);
  const end = dcf(100, 0.05, 5, "fade", 0.09, 0.02, 0, 1)!;
  const mid = dcf(100, 0.05, 5, "fade", 0.09, 0.02, 0, 1, { midYear: true })!;
  near("mid-year discounting lifts value by half a year", mid.enterpriseValue / end.enterpriseValue, Math.sqrt(1.09), 1e-9);
  near("the fade lands next to the terminal rate", end.projectedFcf[9] / end.projectedFcf[8] - 1, 0.05 - (0.03 * 5) / 6, 1e-9);
  const base = { fcf: 100, g1: 0.08, years1: 5, wacc: 0.09, terminalG: 0.025, netDebt: 0, shares: 1 };
  const rows = tornado(base);
  const swings = rows.map((r) => Math.abs(r.high - r.low));
  ok("tornado is sorted by swing", swings.every((v, i) => i === 0 || v <= swings[i - 1]));
  const implied = impliedGrowth(fairValueOf(base), 100, 5, "fade", 0.09, 0.025, 0, 1, { midYear: true });
  near("reverse DCF recovers the growth behind a price", implied, 0.08, 1e-6);
}

eq("new money does not move the time-weighted line", twrIndex([100, 220, 231], [100, 100, 0]).map(Math.round), [100, 120, 126]);

{
  eq("a negative beta is held at the floor", valuationBeta(-0.21), 0.6);
  eq("one strong quarter cannot set the growth default", defaultGrowth(0.36, 1.37, -0.11), 0.05);
}

{
  eq("the US carries no country premium", countryPremium("United States"), 0);
  eq("country premium is measured over the US", countryPremium("Vietnam"), 3.5);
  eq("provider spellings are matched", countryPremium("South Korea"), 0.39);
  eq("an unlisted country is reported as such", countryPremium("Atlantis"), null);
}

console.log("Statement repair");
{
  const none: Statement = { periods: [], rows: {} };
  const only = (inc: Statement, bs = none, cf = none): Statements => ({ inc, bs, cf });

  const blank = only({ periods: ["2025-12-31"], rows: { "Cost Of Revenue": [60], "Gross Profit": [40], "Operating Income": [30] } });
  eq("revenue is cost of revenue plus gross profit", deriveLines(blank).statements.inc.rows["Total Revenue"], [100]);
  ok("and is declared as computed", deriveLines(blank).derived.includes("Total Revenue"));
  const cf = { periods: ["2025-12-31"], rows: { "Depreciation And Amortization": [5], "Operating Cash Flow": [50], "Capital Expenditure": [-20] } };
  const full = deriveLines(only(blank.inc, none, cf)).statements;
  eq("EBITDA is operating profit plus depreciation", full.inc.rows.EBITDA, [35]);
  eq("free cash flow deducts capex", full.cf.rows["Free Cash Flow"], [30]);
  const bank = only({ periods: ["2025-12-31"], rows: { "Net Interest Income": [70], "Non Interest Income": [30] } });
  eq("bank revenue is interest plus other income", deriveLines(bank).statements.inc.rows["Total Revenue"], [100]);

  const mine = { periods: ["2024-09-30", "2025-09-30"], rows: { "Net Income": [10, 11], "Total Debt": [50, 60] } };
  const theirs = {
    periods: ["2022-09-24", "2023-09-30", "2024-09-28", "2025-09-27"],
    rows: { "Net Income": [8, 9, 10, 11], "Total Revenue": [80, 90, 100, 110], "Total Debt": [20, 25, 30, 35] },
  };
  const { statement: merged } = supplementStatement(mine, theirs);
  eq("older filed years extend the history", merged.periods, ["2022-09-24", "2023-09-30", "2024-09-30", "2025-09-30"]);
  eq("a missing line is filled across nearby dates", merged.rows["Total Revenue"], [80, 90, 100, 110]);
  eq("an agreeing line is extended", merged.rows["Net Income"], [8, 9, 10, 11]);
  eq("a line the sources define differently is not spliced", merged.rows["Total Debt"], [null, null, 50, 60]);

  const snapped = shareDates(only({ periods: ["2022-09-30"], rows: { a: [1] } }, { periods: ["2022-09-24"], rows: { b: [1] } }));
  eq("the statements share one set of dates", snapped.bs.periods, ["2022-09-30"]);
  const sparse = {
    periods: ["2021-12-31", "2022-12-31"],
    rows: { a: [null, 1], b: [null, 1], c: [null, 1], d: [null, 1], e: [1, 1], f: [null, 1] },
  };
  eq("a placeholder year is dropped", dropSparse(sparse, 5).periods, ["2022-12-31"]);
}

{
  const none: Statement = { periods: [], rows: {} };
  const inc = {
    periods: ["2022-12-31", "2023-12-31"],
    rows: { "Operating Income": [90, 100], "Pretax Income": [95, 98], "Interest Expense": [5, 10], EBIT: [null, 100] },
  };
  eq("a filled EBIT keeps the provider's definition", deriveLines({ inc, bs: none, cf: none }).statements.inc.rows.EBIT, [90, 100]);
}

console.log("SEC filings");
{
  const year = (y: number, val: number, filed = `${y + 1}-02-01`): FactEntry =>
    ({ form: "10-K", start: `${y}-01-01`, end: `${y}-12-31`, val, filed });
  const cumulative = (end: string, val: number, form = "10-Q"): FactEntry =>
    ({ form, start: "2025-01-01", end, val, filed: "2026-02-01" });
  const facts: CompanyFacts = {
    facts: {
      "us-gaap": {
        Revenues: { units: { USD: [year(2021, 90), year(2022, 100), year(2025, 400)] } },
        RevenueFromContractWithCustomerExcludingAssessedTax: { units: { USD: [year(2022, 70), year(2023, 110), year(2024, 120)] } },
        NetIncomeLoss: { units: { USD: [year(2025, 40, "2026-02-01"), year(2025, 41, "2026-06-01")], EUR: [year(2025, 999)] } },
        PaymentsForRepurchaseOfCommonStock: { units: { USD: [year(2025, 7)] } },
        NetCashProvidedByUsedInOperatingActivities: {
          units: { USD: [cumulative("2025-03-31", 10), cumulative("2025-06-30", 25), cumulative("2025-09-30", 45), cumulative("2025-12-31", 70, "10-K")] },
        },
        EarningsPerShareDiluted: { units: { "USD/shares": [year(2022, 10), year(2025, 2)] } },
      },
    },
  };
  const annual = statementsFromFacts(facts, false, "USD", [{ date: "2024-06-10", ratio: 10 }]);
  eq("revenue joins the concepts a company switched between, broadest first", annual.inc.rows["Total Revenue"], [90, 100, 110, 120, 400]);
  eq("a restatement supersedes the original", annual.inc.rows["Net Income"].at(-1), 41);
  eq("buybacks are an outflow", annual.cf.rows["Repurchase Of Capital Stock"], [-7]);
  eq("EPS filed before a split is restated", annual.inc.rows["Diluted EPS"], [null, 1, null, null, 2]);
  const quarters = statementsFromFacts(facts, true);
  eq("quarters come out of cumulative cash flow", quarters.cf.rows["Operating Cash Flow"], [10, 15, 20, 25]);

  const primary: Statements = {
    inc: { periods: ["2022-12-31", "2023-12-31", "2024-12-31", "2025-12-31"], rows: { "Net Income": [null, null, null, 41], "Tax Provision": [1, 2, 3, 4] } },
    bs: { periods: [], rows: {} }, cf: { periods: [], rows: {} }, currency: "USD",
  };
  eq("a US filer reaches five years", finishStatements(primary, facts, false).statements.inc.periods.length, 5);
  eq("filings in another currency are not mixed in",
    finishStatements({ ...primary, currency: "TWD" }, facts, false).statements.inc.rows["Total Revenue"], undefined);
}

console.log("Currencies");
{
  eq("pence resolve to pounds", majorUnit("GBp"), { currency: "GBP", factor: 0.01 });
  const london = pricesToMajorUnit({ currency: "GBp", currentPrice: 3787.5, marketCap: 212e9, dividendRate: 1.2 });
  eq("a pence price is stated in pounds", [london.currency, london.currentPrice], ["GBP", 37.875]);
  eq("market cap and dividend are already in pounds", [london.marketCap, london.dividendRate], [212e9, 1.2]);
  // A company keeping books at 30 to the dollar: 3,000 of revenue is 100.
  const adr = accountsToQuoteCurrency({
    marketCap: 1000, totalRevenue: 3000, ebitda: 1500, totalDebt: 600, totalCash: 300, freeCashflow: 900,
    debtToEquity: 20, sharesOutstanding: 10, priceToBook: 0.3,
  }, 1 / 30);
  near("accounts convert to the quote currency", adr.freeCashflow as number, 30, 1e-9);
  near("enterprise value uses converted debt and cash", adr.enterpriseValue as number, 1010, 1e-9);
  near("EV/EBITDA follows", adr.enterpriseToEbitda as number, 20.2, 1e-9);
  near("price to book is rebuilt from converted equity", adr.priceToBook as number, 10, 1e-9);
}

console.log("Scorecard inputs");
{
  const make = (over: Partial<Company>, ebit: number): Company => ({
    ticker: "T", name: "T", currency: "USD", sector: "Technology", industry: "Software", exchange: "", info: { ebitda: 50 },
    derived: [], quoteFields: 12, quoteMetricCount: 12,
    annual: {
      inc: { periods: ["2021-12-31", "2023-12-31"], rows: { "Total Revenue": [100, 121], EBIT: [5, ebit], "Interest Expense": [5, 10], "Net Income": [1, 2] } },
      bs: { periods: [], rows: {} }, cf: { periods: ["2023-12-31"], rows: { "Operating Cash Flow": [4], "Free Cash Flow": [3] } },
    },
    quarterly: { inc: { periods: [], rows: {} }, bs: { periods: [], rows: {} }, cf: { periods: [], rows: {} } },
    price: 10, previousClose: 10, shares: 10, marketCap: 100, netDebt: 100, baseFcf: 3, normalisedFcf: 3, dividendHistory: [],
    sources: {}, errors: [], riskFreeRate: 0.04, riskFreeLive: true, statementCurrency: "USD", statementFx: 1,
    filledLines: [], computedLines: [], historyNote: null, ...over,
  });
  near("CAGR counts years, not columns", computeExtras(make({}, 40)).revCagr!, 0.1, 1e-3);
  near("interest cover", computeExtras(make({}, 40)).interestCover!, 4);
  near("an operating loss gives negative cover", computeExtras(make({}, -40)).interestCover!, -4);
  near("net debt over EBITDA", leverageMultiple(make({}, 1))!, 2);
  eq("negative EBITDA has no leverage multiple", leverageMultiple(make({ info: { ebitda: -50 } }, 1)), null);
  const bank = make({ industry: "Banks - Diversified" }, 1);
  eq("a bank is not scored on cash conversion", computeExtras(bank).cashConversion, undefined);
  eq("nor on free cash flow yield", buildScorecard(bank, {}).pillars[0].drivers[0].score, null);
}

console.log("Backup source mapping");
eq("a US symbol maps to Stooq", stooqSymbol("AAPL"), "aapl.us");
eq("a German symbol maps to Stooq", stooqSymbol("SAP.DE"), "sap.de");
eq("a class share keeps its separator", stooqSymbol("BRK-B"), "brk.b.us");
eq("Stooq declines a market it does not cover", stooqSymbol("VNM.VN"), null);

console.log("Markdown");
ok("bold renders", markdownToHtml("**x**").includes("<b>x</b>"));
ok("bullets render as a list", markdownToHtml("- one\n- two").includes("<li>one</li>"));
ok("markup in the source text is escaped", markdownToHtml("<script>alert(1)</script>").includes("&lt;script&gt;"));

console.log("");
if (failures) {
  console.error(`${failures} of ${checks} checks FAILED`);
  process.exit(1);
}
console.log(`All ${checks} checks passed.`);
