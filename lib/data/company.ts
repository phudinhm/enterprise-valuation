// Assembles the company snapshot every module renders from.
//
// `info` is not the raw quote response. Yahoo's quote endpoint is rate-limited
// per source address and regularly returns almost nothing on shared serverless
// infrastructure, while the chart and statement endpoints keep answering. So
// the raw response is topped up from the chart metadata and, when it is still
// threadbare, from the financial statements themselves. Anything filled in this
// way is recorded in `derived`, and the page says so rather than passing a
// computed figure off as reported.

import { isNum, safeDiv, pickNum } from "@/lib/format";
import { Notes, settle } from "@/lib/data/http";
import {
  fetchChart, fetchInfo, fetchStatements, metaToFastInfo, fetchRiskFreeRate, fetchFxRate, estimateBeta,
} from "@/lib/data/yahoo";
import { stooqWindow } from "@/lib/data/stooq";
import { fetchSecFacts, secCikPossible, secStatements } from "@/lib/data/sec";
import type { CompanyFacts, Split } from "@/lib/data/sec";
import { APPROX_EPS, deriveLines, shareDates, supplement, tidy } from "@/lib/data/merge";
import { accountsToQuoteCurrency, repairMultiples, withoutAccounts } from "@/lib/data/currency";
import { EMPTY_STATEMENTS, isEmpty, last, prior, median, dropna, col, toDisplay } from "@/lib/data/frame";
import type { Statements } from "@/lib/data/frame";
import type { Company, Info, PriceBar } from "@/lib/data/types";
import { DATA_SOURCE } from "@/lib/constants";

// The metrics a healthy quote response carries. When most of them are absent
// the quote endpoint has effectively failed, and the app rebuilds them from the
// statements rather than showing a page of dashes.
export const QUOTE_METRICS = [
  "marketCap", "trailingPE", "returnOnEquity", "operatingMargins",
  "currentRatio", "totalRevenue", "freeCashflow", "ebitda",
  "sharesOutstanding", "bookValue", "trailingEps", "profitMargins",
] as const;

const FAST_INFO_MAP: [string, string][] = [
  ["currentPrice", "last_price"],
  ["previousClose", "previous_close"],
  ["marketCap", "market_cap"],
  ["sharesOutstanding", "shares"],
  ["fiftyTwoWeekHigh", "year_high"],
  ["fiftyTwoWeekLow", "year_low"],
  ["fiftyDayAverage", "fifty_day_average"],
  ["twoHundredDayAverage", "two_hundred_day_average"],
];

/** Years and quarters kept. The primary source usually carries four usable
 *  years; the fifth comes from the regulator where there is one. */
const YEARS_KEPT = 5;
const QUARTERS_KEPT = 8;

interface FinishedStatements {
  statements: Statements;
  /** Lines whose gaps were filled from SEC filings. */
  filled: string[];
  /** Lines computed from other reported lines. */
  computed: string[];
}

/** Repairs one basis of the statements: gaps filled from the regulator, then
 *  from accounting identities, then placeholder periods dropped. */
export function finishStatements(
  primary: Statements, facts: CompanyFacts | null, quarterly: boolean, splits: Split[] = [],
): FinishedStatements {
  const backup = tidy(secStatements(facts, quarterly, primary.currency, splits), quarterly ? 12 : 7);
  const { statements: merged, filled } = supplement(primary, backup);
  const { statements, derived } = deriveLines(shareDates(merged));
  return { statements: tidy(statements, quarterly ? QUARTERS_KEPT : YEARS_KEPT), filled, computed: derived };
}

function hasStatements(s: Statements): boolean {
  return !isEmpty(s.inc) || !isEmpty(s.bs) || !isEmpty(s.cf);
}

/** Why the annual history is shorter than five years, in the reader's terms. */
function historyNote(
  ticker: string, years: number, currency: string, facts: CompanyFacts | null, errors: string[],
): string | null {
  if (!years || years >= YEARS_KEPT) return null;
  const have = `${years} annual period${years === 1 ? " is" : "s are"} available for ${ticker}. `;
  if (facts && currency === "USD") return `${have}The company's SEC filings do not carry comparable earlier years.`;
  const lookup = secCikPossible(ticker);
  // A foreign issuer that files with the SEC does so under IFRS, in its own
  // currency, with a different set of line names.
  if (lookup === "unsupported" || currency !== "USD") {
    return `${have}${DATA_SOURCE} publishes about four years, and the free source for a fifth (SEC EDGAR) is read for US companies only.`;
  }
  if (lookup === "unconfigured") {
    return `${have}A fifth year is available from SEC EDGAR once the SEC_CONTACT environment variable is set on this deployment.`;
  }
  return errors.some((e) => e.startsWith("SEC company facts"))
    ? `${have}SEC EDGAR, which supplies the fifth year, did not answer; refresh to try again.`
    : `${have}No SEC filing record was found for this symbol, so there is no source for a fifth year.`;
}

/** Price history from the primary source, falling back to Stooq. Intraday
 *  intervals have no equivalent on the daily-only backup, so the fallback only
 *  rescues daily-and-longer requests — which is all of them except the shortest
 *  chart period. */
export async function loadHistory(
  ticker: string, period: string, interval: string, notes: Notes,
): Promise<{ bars: PriceBar[]; meta: Record<string, unknown>; source: string }> {
  const primary = await settle(
    fetchChart(ticker, period, interval),
    { bars: [] as PriceBar[], meta: {} as Record<string, unknown> },
    notes,
    "price history",
  );
  if (primary.bars.length) {
    notes.source("price history", DATA_SOURCE);
    return { ...primary, source: DATA_SOURCE };
  }
  if (["1d", "1wk", "1mo"].includes(interval)) {
    const backup = await settle(stooqWindow(ticker, period), [] as PriceBar[], notes, "Stooq history");
    if (backup.length) {
      notes.source("price history", "Stooq");
      return { bars: backup, meta: {}, source: "Stooq" };
    }
  }
  return { ...primary, source: DATA_SOURCE };
}

/** Recomputes the headline metrics from the reported statements.
 *
 *  Every value written here is the textbook definition applied to the company's
 *  own filings, so it is a reconstruction of the same number the quote endpoint
 *  would have returned — not an estimate of something else. */
async function rebuildFromStatements(
  ticker: string, merged: Info, annual: Statements, price: number | null, derived: Set<string>,
  foreignAccounts: boolean,
): Promise<Info> {
  const { inc, bs, cf } = annual;
  const put = (key: string, value: number | null | undefined) => {
    if (isNum(value) && !isNum(merged[key])) {
      merged[key] = value;
      derived.add(key);
    }
  };

  let shares = pickNum(merged, "sharesOutstanding");
  // A depositary receipt stands for several ordinary shares (five, for TSMC), so
  // the statement's share count cannot be multiplied by the quoted price.
  if (!isNum(shares) && !foreignAccounts) {
    shares =
      last(bs, "Ordinary Shares Number", "Share Issued") ??
      last(inc, "Diluted Average Shares", "Basic Average Shares");
    put("sharesOutstanding", shares);
  }
  let mcap = pickNum(merged, "marketCap");
  if (!isNum(mcap) && isNum(price) && isNum(shares)) {
    mcap = price * shares;
    put("marketCap", mcap);
  }

  const revenue = last(inc, "Total Revenue");
  const netIncome = last(inc, "Net Income");
  const gross = last(inc, "Gross Profit");
  const opIncome = last(inc, "Operating Income", "EBIT");
  let ebitda = last(inc, "EBITDA");
  const dAndA = last(cf, "Depreciation And Amortization");
  if (!isNum(ebitda) && isNum(opIncome)) ebitda = opIncome + (isNum(dAndA) ? dAndA : 0);

  const equity = last(bs, "Stockholders Equity");
  const assets = last(bs, "Total Assets");
  let debt = last(bs, "Total Debt");
  if (!isNum(debt)) {
    const lt = last(bs, "Long Term Debt");
    const st = last(bs, "Current Debt");
    const total = (isNum(lt) ? lt : 0) + (isNum(st) ? st : 0);
    debt = total || null;
  }
  const cash = last(bs, "Cash And Cash Equivalents");
  const curAssets = last(bs, "Current Assets");
  const curLiab = last(bs, "Current Liabilities");

  let eps = foreignAccounts ? null : last(inc, "Diluted EPS") ?? last(inc, "Basic EPS");
  if (!isNum(eps) && isNum(netIncome) && isNum(shares) && shares) eps = netIncome / shares;

  let fcf = last(cf, "Free Cash Flow");
  if (!isNum(fcf)) {
    const ocf = last(cf, "Operating Cash Flow");
    const capex = last(cf, "Capital Expenditure");
    if (isNum(ocf)) fcf = ocf + (isNum(capex) ? capex : 0);
  }

  put("totalRevenue", revenue);
  put("ebitda", ebitda);
  put("totalDebt", debt);
  put("totalCash", cash);
  put("freeCashflow", fcf);
  put("trailingEps", eps);
  put("grossMargins", safeDiv(gross, revenue));
  put("operatingMargins", safeDiv(opIncome, revenue));
  put("profitMargins", safeDiv(netIncome, revenue));
  put("returnOnEquity", safeDiv(netIncome, equity));
  put("returnOnAssets", safeDiv(netIncome, assets));
  put("currentRatio", safeDiv(curAssets, curLiab));
  put("bookValue", safeDiv(equity, shares));

  const de = safeDiv(debt, equity);
  put("debtToEquity", de === null ? null : de * 100); // reported as a percentage
  put("trailingPE", isNum(eps) && eps > 0 ? safeDiv(price, eps) : null);
  put("priceToBook", safeDiv(price, safeDiv(equity, shares)));
  put("priceToSalesTrailing12Months", safeDiv(mcap, revenue));

  if (isNum(mcap)) {
    const ev = mcap + (isNum(debt) ? debt : 0) - (isNum(cash) ? cash : 0);
    put("enterpriseValue", ev);
    put("enterpriseToEbitda", safeDiv(ev, ebitda));
    put("enterpriseToRevenue", safeDiv(ev, revenue));
  }

  const prevRev = prior(inc, "Total Revenue");
  const prevNi = prior(inc, "Net Income");
  if (isNum(prevRev) && prevRev > 0 && isNum(revenue)) put("revenueGrowth", revenue / prevRev - 1);
  if (isNum(prevNi) && prevNi > 0 && isNum(netIncome)) put("earningsGrowth", netIncome / prevNi - 1);

  if (!isNum(merged.beta)) put("beta", await estimateBeta(ticker));

  return merged;
}

/** Latest reported free cash flow, falling back to operating cash flow less
 *  capex, then to the quote snapshot. */
function baseFreeCashFlow(cf: Statements["cf"], info: Info): number | null {
  const fcf = last(cf, "Free Cash Flow");
  if (isNum(fcf)) return fcf;
  const ocf = last(cf, "Operating Cash Flow");
  const capex = last(cf, "Capital Expenditure");
  if (isNum(ocf)) return ocf + (isNum(capex) ? capex : 0);
  return pickNum(info, "freeCashflow");
}

/** Median free cash flow across reported years — a steadier DCF anchor than a
 *  single year that may be a peak or a trough. */
function normalisedFreeCashFlow(cf: Statements["cf"], fallback: number | null): number | null {
  const direct = dropna(col(cf, "Free Cash Flow"));
  if (direct.length) return median(direct);
  const ocf = col(cf, "Operating Cash Flow");
  const capex = col(cf, "Capital Expenditure");
  if (ocf) {
    const derived = ocf
      .map((v, i) => (isNum(v) ? v + (isNum(capex?.[i]) ? (capex![i] as number) : 0) : null))
      .filter(isNum) as number[];
    if (derived.length) return median(derived);
  }
  return fallback;
}

function convertStatements(s: Statements, rate: number, currency: string): Statements {
  return { inc: toDisplay(s.inc, rate), bs: toDisplay(s.bs, rate), cf: toDisplay(s.cf, rate), currency };
}

export interface LoadCompanyResult {
  company: Company | null;
  reason?: string;
}

export async function loadCompany(ticker: string): Promise<LoadCompanyResult> {
  const symbol = (ticker || "").toUpperCase().trim();
  if (!symbol) return { company: null, reason: "no symbol" };

  const notes = new Notes();

  // Everything the page needs, fetched concurrently: the sequential version was
  // four round trips deep before the first pixel.
  const [rawInfo, chart, rawAnnual, rawQuarterly, facts, dividendChart, riskFree] = await Promise.all([
    settle(fetchInfo(symbol), {} as Info, notes, "quote endpoint"),
    settle(
      fetchChart(symbol, "5d", "1d"),
      { bars: [] as PriceBar[], meta: {} as Record<string, unknown> },
      notes,
      "chart metadata",
    ),
    settle(fetchStatements(symbol, false), EMPTY_STATEMENTS, notes, "statements (annual)"),
    settle(fetchStatements(symbol, true), EMPTY_STATEMENTS, notes, "statements (quarterly)"),
    settle(fetchSecFacts(symbol), null, notes, "SEC company facts"),
    settle(
      // Monthly bars: only the dividend and split events are read, so daily bars
      // would be twenty times the payload for nothing.
      fetchChart(symbol, "5y", "1mo", 3600),
      { bars: [], meta: {} } as Awaited<ReturnType<typeof fetchChart>>,
      notes,
      "dividend history",
    ),
    fetchRiskFreeRate(notes),
  ]);

  const fast = metaToFastInfo(chart.meta);
  const derived = new Set<string>();
  let merged: Info = { ...rawInfo };
  const closes = chart.bars.map((b) => b.close).filter(isNum) as number[];

  const splits = dividendChart.splits ?? [];
  const annualDone = finishStatements(rawAnnual, facts, false, splits);
  const quarterlyDone = finishStatements(rawQuarterly, facts, true, splits);
  let annual = annualDone.statements;
  let quarterly = quarterlyDone.statements;
  const filled = [...new Set([...annualDone.filled, ...quarterlyDone.filled])].sort();
  const computedLines = [...new Set([...annualDone.computed, ...quarterlyDone.computed])].sort();
  if (hasStatements(annual) || hasStatements(quarterly)) {
    notes.source(
      "financial statements",
      !hasStatements(rawAnnual) && !hasStatements(rawQuarterly)
        ? "SEC EDGAR (XBRL company facts)"
        : filled.length ? `${DATA_SOURCE}, gaps filled from SEC EDGAR` : DATA_SOURCE,
    );
  }

  for (const [key, fastKey] of FAST_INFO_MAP) {
    if (!isNum(merged[key]) && isNum(fast[fastKey])) {
      merged[key] = fast[fastKey];
      derived.add(key);
    }
  }
  if (!merged.currency && fast.currency) merged.currency = fast.currency;
  if (!merged.exchange && fast.exchange) merged.exchange = fast.exchange;
  if (!merged.shortName && fast.shortName) merged.shortName = fast.shortName;
  if (!merged.longName && fast.longName) merged.longName = fast.longName;

  // Accounts are often kept in another currency than the shares trade in.
  const quoteCurrency = (merged.currency as string) || "USD";
  const statementCurrency =
    annual.currency ?? quarterly.currency ?? (merged.financialCurrency as string) ?? quoteCurrency;
  const foreignAccounts = statementCurrency !== quoteCurrency;
  let statementFx: number | null = 1;
  if (foreignAccounts) {
    statementFx = await fetchFxRate(statementCurrency, quoteCurrency).catch(() => null);
    if (isNum(statementFx)) {
      annual = convertStatements(annual, statementFx, quoteCurrency);
      quarterly = convertStatements(quarterly, statementFx, quoteCurrency);
      merged = accountsToQuoteCurrency(merged, statementFx, last(quarterly.bs, "Stockholders Equity") ?? last(annual.bs, "Stockholders Equity"));
    } else {
      // Two currencies on one page would look plausible and be wrong, so the
      // accounts are withheld until a rate is available.
      notes.error("statement currency", `no ${statementCurrency} to ${quoteCurrency} rate, so the accounts are not shown`);
      annual = EMPTY_STATEMENTS;
      quarterly = EMPTY_STATEMENTS;
      merged = withoutAccounts(merged);
    }
  }

  const checked = repairMultiples(
    merged, last(quarterly.bs, "Stockholders Equity") ?? last(annual.bs, "Stockholders Equity"),
  );
  merged = checked.info;
  for (const key of checked.repaired) derived.add(key);

  // Price without touching the rebuilt snapshot, so the rebuild below can use
  // it without recursing into the thing it is building.
  let price = pickNum(merged, "currentPrice", "regularMarketPrice");
  if (!isNum(price)) price = closes.length ? closes[closes.length - 1] : pickNum(merged, "previousClose");
  if (!isNum(price)) {
    const backup = await settle(stooqWindow(symbol, "1mo"), [] as PriceBar[], notes, "Stooq price");
    const stooqCloses = backup.map((b) => b.close).filter(isNum) as number[];
    if (stooqCloses.length) {
      price = stooqCloses[stooqCloses.length - 1];
      notes.source("price", "Stooq");
    }
  }

  const quoteFields = QUOTE_METRICS.filter((k) => isNum(merged[k])).length;
  if (quoteFields < 6) {
    await rebuildFromStatements(symbol, merged, annual, price, derived, foreignAccounts);
  }

  if (!isNum(price) && isNum(merged.currentPrice)) price = merged.currentPrice as number;
  if (!isNum(price) || !Object.keys(merged).length) {
    return { company: null, reason: "no usable data" };
  }

  // The implied count covers every share class. Berkshire's listed B shares alone
  // are two thirds of the company, and dividing equity value by them overstates
  // the value of each by half.
  const shares = pickNum(merged, "impliedSharesOutstanding", "sharesOutstanding");
  const marketCapRaw = pickNum(merged, "marketCap");
  const marketCap =
    isNum(marketCapRaw) && marketCapRaw > 0
      ? marketCapRaw
      : isNum(price) && isNum(shares)
        ? price * shares
        : null;

  // Net debt is always a real number. Every branch is filtered through isNum
  // because a NaN out of a sparse balance sheet is truthy in JS the same way it
  // was in Python: `nan || 0` yields nan, and every comparison against it then
  // quietly evaluates false.
  const debtInfo = pickNum(merged, "totalDebt");
  const cashInfo = pickNum(merged, "totalCash");
  let netDebt: number;
  if (isNum(debtInfo) || isNum(cashInfo)) {
    netDebt = (isNum(debtInfo) ? debtInfo : 0) - (isNum(cashInfo) ? cashInfo : 0);
  } else {
    const d = last(annual.bs, "Total Debt");
    const c = last(annual.bs, "Cash And Cash Equivalents");
    netDebt = (isNum(d) ? d : 0) - (isNum(c) ? c : 0);
  }

  // The computed EPS is only comparable with the quoted price when both count
  // the same shares. For a depositary receipt, or a filer that counts in class A
  // equivalents, they do not.
  const reportedShares = last(annual.bs, "Ordinary Shares Number", "Share Issued");
  if (isNum(reportedShares) && isNum(shares) && Math.abs(reportedShares / shares - 1) > 0.2) {
    for (const s of [annual, quarterly]) delete s.inc.rows[APPROX_EPS];
  }

  const baseFcf = baseFreeCashFlow(annual.cf, merged);

  const company: Company = {
    ticker: symbol,
    name: (merged.longName as string) || (merged.shortName as string) || symbol,
    currency: quoteCurrency,
    sector: (merged.sector as string) || "—",
    industry: (merged.industry as string) || "—",
    exchange: (merged.exchange as string) || "—",
    info: merged,
    derived: [...derived].sort(),
    quoteFields,
    quoteMetricCount: QUOTE_METRICS.length,
    annual,
    quarterly,
    price,
    previousClose:
      pickNum(merged, "previousClose", "regularMarketPreviousClose") ??
      chart.bars.at(-2)?.rawClose ?? chart.bars.at(-2)?.close ?? price,
    shares: isNum(shares) && shares > 0 ? shares : null,
    marketCap,
    netDebt,
    baseFcf,
    normalisedFcf: normalisedFreeCashFlow(annual.cf, baseFcf),
    dividendHistory: (dividendChart.dividends ?? []).filter((d) => d.amount > 0),
    sources: notes.sources,
    errors: notes.list(),
    riskFreeRate: riskFree.rate,
    riskFreeLive: riskFree.live,
    statementCurrency,
    statementFx,
    filledLines: filled,
    computedLines: computedLines.filter((n) => annual.inc.rows[n] || annual.cf.rows[n] || quarterly.inc.rows[n] || quarterly.cf.rows[n]),
    historyNote: historyNote(symbol, annual.inc.periods.length, statementCurrency, facts, notes.list()),
  };

  return { company };
}
