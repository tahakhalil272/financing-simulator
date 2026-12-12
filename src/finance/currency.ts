import { code, codes } from "currency-codes";
import { AppError } from "../errors.js";

export type CurrencyInfo = { code: string; name: string; digits: number };
const runtimeCurrencies = new Set(Intl.supportedValuesOf("currency"));

export function isCurrencyCode(currency: string): boolean {
  const record = code(currency);
  return (record !== undefined && record.code === currency) || runtimeCurrencies.has(currency);
}

export function getCurrencyInfo(currency: string): CurrencyInfo {
  const record = code(currency);
  if (!isCurrencyCode(currency)) {
    throw new AppError(400, "CURRENCY_INVALID", "Currency must be an assigned ISO 4217 code in uppercase");
  }
  if (record) return { code: record.code, name: record.currency, digits: record.digits };
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
  if (typeof digits !== "number" || !Number.isInteger(digits)) {
    throw new AppError(500, "CURRENCY_METADATA_INVALID", `Minor-unit precision is unavailable for ${currency}`);
  }
  const name = new Intl.DisplayNames(["en"], { type: "currency" }).of(currency) ?? currency;
  return { code: currency, name, digits };
}

export function minorUnitScale(currency: string): number {
  return 10 ** getCurrencyInfo(currency).digits;
}

export function listCurrencies(): CurrencyInfo[] {
  return [...new Set([...codes(), ...runtimeCurrencies])].sort().map((currency) => getCurrencyInfo(currency));
}
