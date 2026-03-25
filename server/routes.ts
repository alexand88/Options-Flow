import type { Express } from "express";
import type { Server } from "http";
import { differenceInCalendarDays } from "date-fns";
import type {
  OptionContract,
  OptionChain,
  StockQuote,
  ExpirationInfo,
  OptionsResponse,
  ChainVerdict,
} from "../shared/schema";

const YAHOO_BASE = "https://query2.finance.yahoo.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Crumb + cookie cache
let _crumb: string | null = null;
let _cookies: string | null = null;
let _crumbExpiry = 0;

async function yFetch(url: string, opts: any = {}): Promise<any> {
  const { default: fetch } = await import("node-fetch");
  return fetch(url, opts);
}

async function getCrumb(): Promise<{ crumb: string; cookies: string }> {
  if (_crumb && _cookies && Date.now() < _crumbExpiry) {
    return { crumb: _crumb, cookies: _cookies };
  }
  // Step 1: fc.yahoo.com gives us initial A3 cookie without header overflow
  const fcResp = await yFetch("https://fc.yahoo.com", {
    headers: { "User-Agent": UA },
    redirect: "manual",
  });
  const rawCookies: string[] = (fcResp.headers.raw()["set-cookie"] as string[]) || [];
  const cookieStr = rawCookies.map((c: string) => c.split(";")[0]).join("; ");

  // Step 2: get crumb using those cookies
  const crumbResp = await yFetch(`${YAHOO_BASE}/v1/test/getcrumb`, {
    headers: {
      "User-Agent": UA,
      Accept: "text/plain, */*",
      Cookie: cookieStr,
      Referer: "https://finance.yahoo.com/",
    },
  });
  const crumb = (await crumbResp.text()).trim();

  if (!crumb || crumb.length < 3 || crumb.includes("{")) {
    throw new Error("Failed to obtain crumb: " + crumb.substring(0, 80));
  }
  _crumb = crumb;
  _cookies = cookieStr;
  _crumbExpiry = Date.now() + 20 * 60 * 1000;
  return { crumb, cookies: cookieStr };
}

async function fetchYahoo(path: string): Promise<any> {
  const { crumb, cookies } = await getCrumb();
  const sep = path.includes("?") ? "&" : "?";
  const url = `${YAHOO_BASE}${path}${sep}crumb=${encodeURIComponent(crumb)}`;
  const resp = await yFetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      Cookie: cookies,
      Referer: "https://finance.yahoo.com/",
    },
  });
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      _crumb = null; _cookies = null; _crumbExpiry = 0;
    }
    const body = await resp.text();
    throw Object.assign(new Error(`HTTP ${resp.status}`), { responseStatus: resp.status, body });
  }
  return resp.json();
}

function getDteCategory(dte: number): ExpirationInfo["dteCategory"] {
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

function calcLiquidityScore(c: any): number {
  let score = 0;
  const vol = c.volume || 0;
  if (vol >= 1000) score += 30; else if (vol >= 500) score += 24;
  else if (vol >= 100) score += 18; else if (vol >= 50) score += 12;
  else if (vol >= 10) score += 6;
  const oi = c.openInterest || 0;
  if (oi >= 5000) score += 30; else if (oi >= 1000) score += 24;
  else if (oi >= 500) score += 18; else if (oi >= 100) score += 12;
  else if (oi >= 50) score += 6;
  const bid = c.bid || 0, ask = c.ask || 0;
  const mid = (bid + ask) / 2;
  if (mid > 0) {
    const spreadPct = (ask - bid) / mid;
    if (spreadPct <= 0.02) score += 40; else if (spreadPct <= 0.05) score += 32;
    else if (spreadPct <= 0.10) score += 24; else if (spreadPct <= 0.20) score += 16;
    else if (spreadPct <= 0.35) score += 8;
  }
  return Math.min(100, score);
}

function rv(v: any): number {
  if (v == null) return 0;
  if (typeof v === "object" && "raw" in v) return Number(v.raw) || 0;
  return Number(v) || 0;
}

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
    const { delta, gamma, theta } = calcGreeks(type, underlyingPrice, strike, T, 0.05, iv);
    return {
      contractSymbol: c.contractSymbol ?? "",
      strike, currency: c.currency ?? "USD",
      lastPrice: rv(c.lastPrice), change: rv(c.change),
      percentChange: rv(c.percentChange),
      volume: rv(c.volume), openInterest: rv(c.openInterest),
      bid, ask, contractSize: c.contractSize ?? "REGULAR",
      expiration: rv(c.expiration), lastTradeDate: rv(c.lastTradeDate),
      impliedVolatility: iv, inTheMoney: c.inTheMoney ?? false,
      spread, spreadPct, delta, gamma, theta,
      liquidityScore: calcLiquidityScore({ ...c, bid, ask }),
    };
  });
}

export function registerRoutes(httpServer: Server, app: Express) {
  // CORS: allow requests from any origin (needed for static Perplexity-hosted frontend)
  app.use("/api", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(200);
    next();
  });

  // Fetch expirations + quote + first chain
  app.get("/api/options/:ticker", async (req, res) => {
    const ticker = (req.params.ticker || "").toUpperCase().trim();
    if (!ticker || ticker.length > 10) return res.status(400).json({ error: "Invalid ticker" });
    try {
      const data = await fetchYahoo(`/v7/finance/options/${ticker}?lang=en-US&region=US&corsDomain=finance.yahoo.com`);
      const result = data?.optionChain?.result?.[0];
      if (!result) return res.status(404).json({ error: `No options data found for ${ticker}` });
      const quote = result.quote;
      const underlyingPrice = quote?.regularMarketPrice ?? 0;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const expirations: ExpirationInfo[] = (result.expirationDates ?? []).map((ts: number) => {
        const expDate = new Date(ts * 1000); expDate.setUTCHours(0, 0, 0, 0);
        const dte = Math.max(0, differenceInCalendarDays(expDate, today));
        return { date: ts, label: formatExpLabel(ts, dte), dte, dteCategory: getDteCategory(dte) };
      });
      const stockQuote: StockQuote = {
        ticker, price: underlyingPrice,
        change: quote?.regularMarketChange ?? 0,
        changePercent: quote?.regularMarketChangePercent ?? 0,
        volume: quote?.regularMarketVolume ?? 0,
        marketCap: quote?.marketCap,
        shortName: quote?.shortName ?? ticker,
      };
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
      res.json({ quote: stockQuote, expirations, chain, underlyingPrice } as OptionsResponse);
    } catch (err: any) {
      console.error(`Options fetch error for ${ticker}:`, err.message, err.body?.substring?.(0, 100));
      res.status(500).json({ error: "Failed to fetch options data. Try again." });
    }
  });

  // Fetch chain for specific expiration
  app.get("/api/options/:ticker/chain", async (req, res) => {
    const ticker = (req.params.ticker || "").toUpperCase().trim();
    const { expiration } = req.query;
    if (!ticker || !expiration) return res.status(400).json({ error: "ticker and expiration required" });
    try {
      const data = await fetchYahoo(
        `/v7/finance/options/${ticker}?date=${expiration}&lang=en-US&region=US&corsDomain=finance.yahoo.com`
      );
      const result = data?.optionChain?.result?.[0];
      if (!result) return res.status(404).json({ error: `No chain for ${ticker}` });
      const underlyingPrice = result.quote?.regularMarketPrice ?? 0;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const expTs = parseInt(expiration as string, 10);
      const expDate = new Date(expTs * 1000); expDate.setUTCHours(0, 0, 0, 0);
      const dte = Math.max(0, differenceInCalendarDays(expDate, today));
      const T = Math.max(dte, 0.5) / 365;
      const opt = result.options?.[0];
      if (!opt) return res.status(404).json({ error: "No option chain data" });
      const chain: OptionChain = {
        calls: parseContracts(opt.calls ?? [], "call", underlyingPrice, T),
        puts: parseContracts(opt.puts ?? [], "put", underlyingPrice, T),
        expirationDate: rv(opt.expirationDate) || expTs,
        hasMiniOptions: opt.hasMiniOptions ?? false,
      };
      res.json({ chain, underlyingPrice });
    } catch (err: any) {
      console.error(`Chain error for ${ticker}:`, err.message);
      res.status(500).json({ error: "Failed to fetch chain. Try again." });
    }
  });

  // Verdict endpoint
  app.post("/api/verdict", (req, res) => {
    const { chain, underlyingPrice, tradeMode } = req.body;
    if (!chain || !underlyingPrice) return res.status(400).json({ error: "chain and underlyingPrice required" });
    const allContracts = [...(chain.calls ?? []), ...(chain.puts ?? [])];
    const atm = allContracts.filter(
      (c: OptionContract) => Math.abs(c.strike - underlyingPrice) / underlyingPrice <= 0.05
    );
    if (atm.length === 0) return res.json({ verdict: "skip", reason: "No near-ATM contracts found.", liquidityPct: 0 });
    const liquidContracts = atm.filter((c: OptionContract) => c.liquidityScore >= 50);
    const liquidityPct = Math.round((liquidContracts.length / atm.length) * 100);
    const avgScore = atm.reduce((s: number, c: OptionContract) => s + c.liquidityScore, 0) / atm.length;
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
    res.json({ verdict, reason, liquidityPct } as ChainVerdict);
  });
}
