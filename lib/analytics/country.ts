// The extra return a cost of equity carries for where a company operates.

import { COUNTRY_PREMIUMS } from "@/lib/analytics/countryPremiums";

/** Spellings the quote provider uses that differ from the table's. */
const ALIASES: Record<string, string> = {
  "south korea": "korea",
  "czech republic": "czechia",
  "türkiye": "turkey",
  macau: "macao",
};

const key = (name: string) => {
  const k = name.trim().toLowerCase();
  return ALIASES[k] ?? k;
};

const BY_KEY = new Map(Object.entries(COUNTRY_PREMIUMS).map(([name, pct]) => [key(name), pct]));

/** The base rate is the US yield and the equity risk premium is a US one, so
 *  what a country adds is its risk above the US, never less than nothing. */
const US = BY_KEY.get("united states") ?? 0;

/** Country risk premium over the US in percent, or null when not listed. */
export function countryPremium(country: unknown): number | null {
  const listed = typeof country === "string" ? BY_KEY.get(key(country)) : undefined;
  return listed === undefined ? null : Math.max(0, Math.round((listed - US) * 100) / 100);
}
