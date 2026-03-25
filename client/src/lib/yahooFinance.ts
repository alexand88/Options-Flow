/**
 * yahooFinance.ts — All data fetching and calculations run entirely in the browser.
 * No backend required. Calls Yahoo Finance directly via their public CORS-enabled API.
 */

import { differenceInCalendarDays } from "date-fns";
import type {
  OptionContract,
  OptionChain,
  StockQuote,
  ExpirationInfo,
  OptionsResponse,
  ChainVerdict,
} from "../../../shared/schema";

const YAHOO_BASE = "https://query1.finance.yahoo.com";

// ─── Helpers ────────────────────────────────────────────────────────────────

function rv(v: any): number {
  if (v == null) return 0;
  if (typeof v === "object" && "raw" in v) return Number(v.raw) || 0;
  return Number(v) || 0;
}

export function getDteCategory(dte: number): ExpirationInfo["dteCategory"] {
  if (dte === 0) return "0dte";
  if (dte <= 7) return "weekly";
  if (dte <= 45) return "monthly";
  if (dte <= 180) return "quarterly";
  return "leaps";
}

function formatExpLabel(ts: number, dte: number): string {
  const d = new Date(ts * 1000);
  const month = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = d.getUTCDate();
  const year = d.getUTCFullYear();
  const dteStr = dte === 0 ? "0DTE" : `${dte}d`;
  return `${month} ${day}, ${year} (${dteStr})`;
}

// ─── Black-Scholes Greeks ───────────────────────────────────────────────────

function calcGreeks(
  optionType: "call" | "put",
  S: number, K: number, T: number, r: number, sigma: number
): { delta: number; gamma: number; theta: number } {
  if (T <= 0 || sigma <= 0) {
    const delta = optionType === "call" ? (S > K ? 1 : 0) : S < K ? -1 : 0;
    return { delta, gamma: 0, theta: 0 };
  }
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const phi = (x: number) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  const Phi = (x: number): number => {
    const neg = x < 0;
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    const cdf = 1 - phi(Math.abs(x)) * poly;
    return neg ? 1 - cdf : cdf;
  };
  const delta = optionType === "call" ? Phi(d1) : Phi(d1) - 1;
  const gamma = phi(d1) / (S * sigma * sqrtT);
  const thetaRaw = optionType === "call"
    ? (-S * phi(d1) * sigma) / (2 * sqrtT) - r * K * Math.exp(-r * T) * Phi(d2)
    : (-S * phi(d1) * sigma) / (2 * sqrtT) + r * K * Math.exp(-r * T) * Phi(-d2);
  return { delta, gamma, theta: thetaRaw / 365 };
}

// ─── Liquidity Score ────────────────────────────────────────────────────────

function calcLiquidityScore(bid: number, ask: number, volume: number, oi: number): number {
  let score = 0;
  if (volume >= 1000) score += 30; else if (volume >= 500) score += 24;
  else if (volume >= 100) score += 18; else if (volume >= 50) score += 12;
  else if (volume >= 10) score += 6;
  if (oi >= 5000) score += 30; else if (oi >= 1000) score += 24;
  else if (oi >= 500) score += 18; else if (oi >= 100) score += 12;
  else if (oi >= 50) score += 6;
  const mid = (bid + ask) / 2;
  if (mid > 0) {
    const spreadPct = (ask - bid) / mid;
    if (spreadPct <= 0.02) score += 40; else if (spreadPct <= 0.05) score += 32;
    else if (spreadPct <= 0.10) score += 24; else if (spreadPct <= 0.20) score += 16;
    else if (spreadPct <= 0.35) score += 8;
  }
  return Math.min(100, score);
}

// ─── Parse Contracts ────────────────────────────────────────────────────────

function parseContracts(
  list: any[], type: "call" | "put", underlyingPrice: number, T: number
): OptionContract[] {
  if (!Array.isArray(list)) return [];
  return list.map((c: any) => {
    const bid = rv(c.bid), ask = rv(c.ask);
    const spread = Math.max(0, ask - bid);
    const mid = (bid + ask) / 2;
    const spreadPct = mid > 0 ? spread / mid : 0;
    const iv = rv(c.impliedVolatility);
    const strike = rv(c.strike);
    const volume = rv(c.volume);
    const openInterest = rv(c.openInterest);
    const { delta, gamma, theta } = calcGreeks(type, underlyingPrice, strike, T, 0.05, iv);
    return {
      contractSymbol: c.contractSymbol ?? "",
      strike,
      currency: c.currency ?? "USD",
      lastPrice: rv(c.lastPrice),
      change: rv(c.change),
      percentChange: rv(c.percentChange),
      volume,
      openInterest,
      bid, ask,
      contractSize: c.contractSize ?? "REGULAR",
      expiration: rv(c.expiration),
      lastTradeDate: rv(c.lastTradeDate),
      impliedVolatility: iv,
      inTheMoney: c.inTheMoney ?? false,
      spread, spreadPct, delta, gamma, theta,
      liquidityScore: calcLiquidityScore(bid, ask, volume, openInterest),
    };
  });
}

// ─── Verdict ────────────────────────────────────────────────────────────────

export function computeVerdict(
  chain: OptionChain,
  underlyingPrice: number,
  tradeMode: "momentum" | "swing" | "moretime"
): ChainVerdict {
  const allContracts = [...chain.calls, ...chain.puts];
  const atm = allContracts.filter(
    (c) => Math.abs(c.strike - underlyingPrice) / underlyingPrice <= 0.05
  );
  if (atm.length === 0) return { verdict: "skip", reason: "No near-ATM contracts found.", liquidityPct: 0 };
  const liquidContracts = atm.filter((c) => c.liquidityScore >= 50);
  const liquidityPct = Math.round((liquidContracts.length / atm.length) * 100);
  const avgScore = atm.reduce((s, c) => s + c.liquidityScore, 0) / atm.length;
  let verdict: ChainVerdict["verdict"];
  let reason: string;
  if (avgScore >= 65 && liquidityPct >= 60) {
    verdict = "good";
    reason = `${liquidityPct}% of near-ATM strikes are liquid. Tight spreads, solid vol/OI. Chain is tradeable.`;
  } else if (avgScore >= 40 || liquidityPct >= 40) {
    verdict = "questionable";
    reason = `${liquidityPct}% of near-ATM strikes pass liquidity. Spreads may be wide — use limit orders.`;
  } else {
    verdict = "skip";
    reason = `Only ${liquidityPct}% of near-ATM strikes are liquid. Wide spreads, thin volume — high fill risk.`;
  }
  if (tradeMode === "momentum" && verdict !== "skip") reason += " Momentum: prioritize strikes with liq score ≥ 70.";
  else if (tradeMode === "swing" && verdict !== "skip") reason += " Swing: target delta 0.30–0.50 with OI > 500.";
  else if (tradeMode === "moretime" && verdict !== "skip") reason += " More time: check OI depth across multiple strikes.";
  return { verdict, reason, liquidityPct };
}

// ─── Fetch helpers ──────────────────────────────────────────────────────────

async function yGet(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: {
      "Accept": "application/json, text/plain, */*",
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Yahoo Finance returned ${res.status}${body ? ": " + body.substring(0, 120) : ""}`);
  }
  return res.json();
}

// ─── Public API ─────────────────────────────────────────────────────────────

/** Fetch expirations + quote for a ticker */
export async function fetchExpirations(ticker: string): Promise<OptionsResponse> {
  const data = await yGet(
    `${YAHOO_BASE}/v7/finance/options/${encodeURIComponent(ticker)}?lang=en-US&region=US&corsDomain=finance.yahoo.com`
  );
  const result = data?.optionChain?.result?.[0];
  if (!result) throw new Error(`No options data found for ${ticker}`);

  const quote = result.quote;
  const underlyingPrice: number = quote?.regularMarketPrice ?? 0;

  const today = new Date(); today.setHours(0, 0, 0, 0);
  const expirations: ExpirationInfo[] = (result.expirationDates ?? []).map((ts: number) => {
    const expDate = new Date(ts * 1000); expDate.setUTCHours(0, 0, 0, 0);
    const dte = Math.max(0, differenceInCalendarDays(expDate, today));
    return { date: ts, label: formatExpLabel(ts, dte), dte, dteCategory: getDteCategory(dte) };
  });

  const stockQuote: StockQuote = {
    ticker,
    price: underlyingPrice,
    change: quote?.regularMarketChange ?? 0,
    changePercent: quote?.regularMarketChangePercent ?? 0,
    volume: quote?.regularMarketVolume ?? 0,
    marketCap: quote?.marketCap,
    shortName: quote?.shortName ?? ticker,
  };

  // Parse first chain if available
  let chain: OptionChain | undefined;
  if (result.options?.[0]) {
    const opt = result.options[0];
    const firstExp = expirations[0];
    const T = Math.max(firstExp?.dte ?? 1, 0.5) / 365;
    chain = {
      calls: parseContracts(opt.calls ?? [], "call", underlyingPrice, T),
      puts: parseContracts(opt.puts ?? [], "put", underlyingPrice, T),
      expirationDate: rv(opt.expirationDate),
      hasMiniOptions: opt.hasMiniOptions ?? false,
    };
  }

  return { quote: stockQuote, expirations, chain, underlyingPrice };
}

/** Fetch chain for a specific expiration timestamp */
export async function fetchChain(
  ticker: string,
  expiration: number
): Promise<{ chain: OptionChain; underlyingPrice: number }> {
  const data = await yGet(
    `${YAHOO_BASE}/v7/finance/options/${encodeURIComponent(ticker)}?date=${expiration}&lang=en-US&region=US&corsDomain=finance.yahoo.com`
  );
  const result = data?.optionChain?.result?.[0];
  if (!result) throw new Error(`No chain data for ${ticker}`);

  const underlyingPrice: number = result.quote?.regularMarketPrice ?? 0;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const expDate = new Date(expiration * 1000); expDate.setUTCHours(0, 0, 0, 0);
  const dte = Math.max(0, differenceInCalendarDays(expDate, today));
  const T = Math.max(dte, 0.5) / 365;

  const opt = result.options?.[0];
  if (!opt) throw new Error("No option chain data in response");

  const chain: OptionChain = {
    calls: parseContracts(opt.calls ?? [], "call", underlyingPrice, T),
    puts: parseContracts(opt.puts ?? [], "put", underlyingPrice, T),
    expirationDate: rv(opt.expirationDate) || expiration,
    hasMiniOptions: opt.hasMiniOptions ?? false,
  };

  return { chain, underlyingPrice };
}
