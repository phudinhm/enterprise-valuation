// One currency per company.
//
// A listing can carry up to three: the quote (pence for London), the major unit
// its market cap is stated in (pounds), and the currency its accounts are kept
// in (dollars for Shell, Taiwan dollars for TSMC's New York line). Dividing one
// by another without converting produced a 56% free cash flow yield for TSMC,
// so everything is brought into the quote's major currency once, on load, and
// nothing downstream has to know there was ever a difference.

import { isNum, safeDiv } from "@/lib/format";
import type { Info } from "@/lib/data/types";

const MINOR_UNITS: Record<string, string> = { GBp: "GBP", GBX: "GBP", ZAc: "ZAR", ILA: "ILS" };

/** The major currency and the factor that converts a quoted price into it. */
export function majorUnit(currency: unknown): { currency: string | null; factor: number } {
  if (typeof currency !== "string" || !currency) return { currency: null, factor: 1 };
  const major = MINOR_UNITS[currency];
  return major ? { currency: major, factor: 0.01 } : { currency, factor: 1 };
}

// Quoted in the minor unit. Market cap, EPS and the forward dividend rate are
// already stated in the major one, so they are deliberately not listed.
const PRICE_FIELDS = [
  "currentPrice", "regularMarketPrice", "previousClose", "regularMarketPreviousClose", "open",
  "regularMarketOpen", "dayLow", "dayHigh", "regularMarketDayLow", "regularMarketDayHigh",
  "bid", "ask", "fiftyTwoWeekLow", "fiftyTwoWeekHigh", "allTimeHigh", "allTimeLow",
  "fiftyDayAverage", "twoHundredDayAverage", "targetHighPrice", "targetLowPrice",
  "targetMeanPrice", "targetMedianPrice", "preMarketPrice", "postMarketPrice",
  "chartPreviousClose",
];

/** Restates a quote or chart-metadata record in the major currency unit. */
export function pricesToMajorUnit(info: Info): Info {
  const { currency, factor } = majorUnit(info.currency);
  if (factor === 1) return info;
  const out: Info = { ...info, currency };
  for (const key of PRICE_FIELDS) if (isNum(out[key])) out[key] = (out[key] as number) * factor;
  return out;
}

const STATEMENT_FIELDS = [
  "totalRevenue", "ebitda", "totalDebt", "totalCash", "freeCashflow", "operatingCashflow",
  "grossProfits", "netIncomeToCommon", "revenuePerShare", "totalCashPerShare",
];

/** Restates the quote snapshot's accounting figures in the quote currency, and
 *  recomputes the ratios the provider built by mixing the two. */
export function accountsToQuoteCurrency(info: Info, rate: number, reportedEquity?: number | null): Info {
  const out: Info = { ...info };
  for (const key of STATEMENT_FIELDS) if (isNum(out[key])) out[key] = (out[key] as number) * rate;

  // Debt-to-equity is a pure ratio, so with debt converted it yields equity
  // where no balance sheet was loaded.
  const n = (k: string) => (isNum(out[k]) ? (out[k] as number) : null);
  const de = n("debtToEquity");
  const equity = isNum(reportedEquity)
    ? reportedEquity
    : isNum(de) && de > 0 ? safeDiv(n("totalDebt"), de / 100) : null;
  setEnterprise(out);
  setBook(out, equity);
  return out;
}

function put(info: Info, key: string, v: number | null) {
  if (isNum(v)) info[key] = v;
  else delete info[key];
}

const field = (info: Info, k: string): number | null => (isNum(info[k]) ? (info[k] as number) : null);

function ownEnterpriseValue(info: Info): number | null {
  const mcap = field(info, "marketCap");
  const debt = field(info, "totalDebt");
  const cash = field(info, "totalCash");
  return isNum(mcap) && (isNum(debt) || isNum(cash)) ? mcap + (debt ?? 0) - (cash ?? 0) : null;
}

function setEnterprise(info: Info) {
  const ev = ownEnterpriseValue(info);
  put(info, "enterpriseValue", ev);
  put(info, "enterpriseToEbitda", safeDiv(ev, field(info, "ebitda")));
  put(info, "enterpriseToRevenue", safeDiv(ev, field(info, "totalRevenue")));
  put(info, "priceToSalesTrailing12Months", safeDiv(field(info, "marketCap"), field(info, "totalRevenue")));
}

function setBook(info: Info, equity: number | null) {
  put(info, "bookValue", safeDiv(equity, field(info, "impliedSharesOutstanding") ?? field(info, "sharesOutstanding")));
  put(info, "priceToBook", isNum(equity) && equity > 0 ? safeDiv(field(info, "marketCap"), equity) : null);
}

/** Replaces provider multiples that contradict the provider's own inputs, and
 *  says which. Berkshire is the case in point: its book value is quoted per
 *  class A share against a class B price, a price-to-book of 0.001, and its
 *  enterprise value comes back negative. */
export function repairMultiples(info: Info, equity?: number | null): { info: Info; repaired: string[] } {
  const out: Info = { ...info };
  const repaired: string[] = [];
  const far = (quoted: number | null, own: number | null, tolerance: number) =>
    isNum(quoted) && isNum(own) && own !== 0 && Math.abs(quoted / own - 1) > tolerance;

  if (far(field(out, "enterpriseValue"), ownEnterpriseValue(out), 0.25)) {
    setEnterprise(out);
    repaired.push("enterpriseValue", "enterpriseToEbitda", "enterpriseToRevenue");
  }
  const mcap = field(out, "marketCap");
  const pb = field(out, "priceToBook");
  if (isNum(equity) && equity > 0) {
    if (far(pb, safeDiv(mcap, equity), 0.25)) {
      setBook(out, equity);
      repaired.push("bookValue", "priceToBook");
    }
  } else if (isNum(pb) && pb < 0.02) {
    // No equity to rebuild it from, and no listed company trades at 1% of book.
    delete out.priceToBook;
    delete out.bookValue;
  }
  return { info: out, repaired };
}

/** The snapshot with everything that depends on the accounts removed, for when
 *  no exchange rate is available to restate them. */
export function withoutAccounts(info: Info): Info {
  const out: Info = { ...info };
  for (const key of [
    ...STATEMENT_FIELDS, "enterpriseValue", "enterpriseToEbitda", "enterpriseToRevenue",
    "priceToSalesTrailing12Months", "bookValue", "priceToBook",
  ]) delete out[key];
  return out;
}
