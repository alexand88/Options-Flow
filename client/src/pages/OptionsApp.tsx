import { useState, useCallback, useRef, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { computeVerdict } from "@/lib/yahooFinance";
import {
  Search, TrendingUp, TrendingDown, RefreshCw,
  GitCompare, X, Info,
  Zap, CalendarDays, Moon, Sun, BarChart2, AlertCircle
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  OptionsResponse, ExpirationInfo, OptionContract, OptionChain, ChainVerdict
} from "../../../shared/schema";

// API base URL — set VITE_API_BASE in env to point to the deployed backend
const API_BASE = (import.meta as any).env?.VITE_API_BASE ?? "";
async function apiFetch(path: string, opts?: RequestInit) {
  const res = await fetch(`${API_BASE}${path}`, opts);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(body?.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

type TradeMode = "momentum" | "swing" | "moretime";
type DteFilter = "all" | "0dte" | "weekly" | "monthly" | "quarterly" | "leaps";

interface ChainPanelData {
  expInfo: ExpirationInfo;
  chain: OptionChain;
  underlyingPrice: number;
  verdict?: ChainVerdict;
}

function fmt(v: number, decimals = 2): string {
  if (v == null || isNaN(v)) return "—";
  return v.toFixed(decimals);
}
function fmtK(v: number): string {
  if (!v || v === 0) return "—";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(0)}K`;
  return v.toFixed(0);
}
function fmtIV(v: number): string {
  if (!v || isNaN(v)) return "—";
  return `${(v * 100).toFixed(1)}%`;
}
function liquidityColor(score: number): string {
  if (score >= 65) return "liq-good";
  if (score >= 40) return "liq-ok";
  return "liq-bad";
}
function liquidityBarColor(score: number): string {
  if (score >= 65) return "hsl(142 72% 44%)";
  if (score >= 40) return "hsl(38 92% 52%)";
  return "hsl(0 72% 58%)";
}
function dteBadgeClass(cat: ExpirationInfo["dteCategory"]): string {
  return `dte-${cat}`;
}
function getTradeModeHint(mode: TradeMode, dte: number): string {
  if (mode === "momentum") {
    if (dte <= 7) return "0–7 DTE: peak gamma, fast decay. Tight strikes, high delta (0.50–0.80).";
    return "Momentum: shorter expiry has more responsive deltas.";
  }
  if (mode === "swing") {
    if (dte >= 14 && dte <= 60) return "14–60 DTE: sweet spot for swing trades. Good theta/gamma balance.";
    return "Swing: target 30–45 DTE for best time-value management.";
  }
  if (dte >= 60) return "60+ DTE: slower decay, more room for thesis to play out.";
  return "Consider 60–180 DTE for more-time strategies (LEAPS, long spreads).";
}

function scoreContract(c: OptionContract, underlyingPrice: number, mode: TradeMode): number {
  const range = mode === "momentum" ? 0.03 : mode === "swing" ? 0.05 : 0.08;
  const distPct = Math.abs(c.strike - underlyingPrice) / underlyingPrice;
  if (distPct > range) return 0;
  let s = c.liquidityScore;
  const d = Math.abs(c.delta ?? 0.5);
  if (mode === "momentum" && d >= 0.5 && d <= 0.8) s += 20;
  if (mode === "swing" && d >= 0.3 && d <= 0.5) s += 20;
  if (mode === "moretime" && d >= 0.25 && d <= 0.45) s += 20;
  return s;
}

function getBestStrikes(chain: OptionChain, underlyingPrice: number, mode: TradeMode): Set<number> {
  const best = new Set<number>();
  const topCalls = [...chain.calls]
    .map(c => ({ strike: c.strike, score: scoreContract(c, underlyingPrice, mode) }))
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  const topPuts = [...chain.puts]
    .map(c => ({ strike: c.strike, score: scoreContract(c, underlyingPrice, mode) }))
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  [...topCalls, ...topPuts].forEach(c => best.add(c.strike));
  return best;
}

/** Returns the single top-pick strike (highest score across all contracts) */
function getTopPickStrike(chain: OptionChain, underlyingPrice: number, mode: TradeMode): number | null {
  const allScored = [
    ...chain.calls.map(c => ({ strike: c.strike, score: scoreContract(c, underlyingPrice, mode) })),
    ...chain.puts.map(c => ({ strike: c.strike, score: scoreContract(c, underlyingPrice, mode) })),
  ].filter(x => x.score > 0);
  if (!allScored.length) return null;
  return allScored.sort((a, b) => b.score - a.score)[0].strike;
}

function Logo() {
  return (
    <svg aria-label="OptionFlow" viewBox="0 0 32 32" width="28" height="28" fill="none" className="flex-shrink-0">
      <rect width="32" height="32" rx="6" fill="hsl(165 64% 44%)"/>
      <path d="M6 22 L12 14 L18 18 L26 8" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
      <circle cx="26" cy="8" r="2.5" fill="white"/>
      <path d="M22 22 L26 22" stroke="white" strokeWidth="2" strokeLinecap="round" opacity="0.6"/>
      <path d="M20 25 L26 25" stroke="white" strokeWidth="2" strokeLinecap="round" opacity="0.4"/>
    </svg>
  );
}

function OptionRow({
  call, put, strike, underlyingPrice, isAtm, isHighlighted, isTopPick, onSelect, atmRef
}: {
  call?: OptionContract; put?: OptionContract;
  strike: number; underlyingPrice: number;
  isAtm: boolean; isHighlighted: boolean; isTopPick: boolean;
  onSelect: (c: OptionContract, type: "call" | "put") => void;
  atmRef?: React.RefObject<HTMLTableRowElement>;
}) {
  const rowClass = isAtm ? "atm-row" : isHighlighted ? "highlighted-row" : "";

  const Cell = ({ c, type }: { c?: OptionContract; type: "call" | "put" }) => {
    if (!c) return (
      <>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
        <td className="tabular text-right text-muted-foreground">—</td>
      </>
    );
    const spreadClass = c.spreadPct <= 0.05 ? "positive" : c.spreadPct <= 0.15 ? "" : "negative";
    const colorCls = type === "call" ? "calls-col" : "puts-col";
    const handleClick = () => onSelect(c, type);
    return (
      <>
        <td className={`tabular text-right ${colorCls} cursor-pointer`} onClick={handleClick}>{fmt(c.bid)}</td>
        <td className={`tabular text-right ${colorCls} cursor-pointer`} onClick={handleClick}>{fmt(c.ask)}</td>
        <td className={`tabular text-right ${spreadClass} text-xs cursor-pointer`} onClick={handleClick}>{fmt(c.spread)} <span className="text-muted-foreground">({(c.spreadPct*100).toFixed(1)}%)</span></td>
        <td className={`tabular text-right ${colorCls} cursor-pointer`} onClick={handleClick}>{fmt(c.lastPrice)}</td>
        <td className="tabular text-right cursor-pointer" onClick={handleClick}>{fmtK(c.volume)}</td>
        <td className="tabular text-right cursor-pointer" onClick={handleClick}>{fmtK(c.openInterest)}</td>
        <td className="tabular text-right cursor-pointer" onClick={handleClick}>{fmtIV(c.impliedVolatility)}</td>
        <td className={`tabular text-right ${type === "call" ? "positive" : "negative"} cursor-pointer`} onClick={handleClick}>{fmt(c.delta, 3)}</td>
        <td className="tabular text-right text-muted-foreground cursor-pointer" onClick={handleClick}>{fmt(c.gamma, 4)}</td>
        <td className={`tabular text-right ${c.theta < 0 ? "negative" : ""} text-xs cursor-pointer`} onClick={handleClick}>
          <span className={`liq-dot ${liquidityColor(c.liquidityScore)}`}/>
          {fmt(c.theta, 3)}
        </td>
      </>
    );
  };

  return (
    <tr
      ref={isAtm ? atmRef : undefined}
      className={rowClass}
    >
      <Cell c={call} type="call" />
      <td className="strike-cell tabular text-center font-semibold text-sm" style={{ position: "relative" }}  onClick={() => { if (call) onSelect(call, "call"); else if (put) onSelect(put, "put"); }}>
        {isTopPick && (
          <span
            title="Top pick for this trade mode"
            style={{
              position: "absolute", top: 1, right: 2,
              fontSize: "9px", lineHeight: 1,
              color: "hsl(45 100% 55%)",
              fontWeight: 700,
              pointerEvents: "none",
              textShadow: "0 0 4px hsl(45 100% 55% / 0.6)",
            }}
          >★</span>
        )}
        {strike.toFixed(strike < 10 ? 2 : strike % 1 !== 0 ? 2 : 0)}
      </td>
      <Cell c={put} type="put" />
    </tr>
  );
}

function ChainPanel({
  data, tradeMode, onClose, compact = false,
}: {
  data: ChainPanelData; tradeMode: TradeMode; onClose?: () => void; compact?: boolean;
}) {
  const { expInfo, chain, underlyingPrice, verdict } = data;
  const [selectedContract, setSelectedContract] = useState<{ contract: OptionContract; type: "call" | "put" } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atmRef = useRef<HTMLTableRowElement>(null);

  // Auto-scroll to ATM row when chain changes
  useEffect(() => {
    if (!compact && atmRef.current && scrollRef.current) {
      setTimeout(() => {
        const row = atmRef.current;
        const container = scrollRef.current;
        if (row && container) {
          const rowTop = row.offsetTop;
          const containerH = container.clientHeight;
          container.scrollTop = rowTop - containerH / 2 + row.clientHeight / 2;
        }
      }, 100);
    }
  }, [chain, compact]);

  const strikeSet = new Set<number>([
    ...chain.calls.map(c => c.strike),
    ...chain.puts.map(c => c.strike),
  ]);
  const allStrikes = Array.from(strikeSet).sort((a, b) => a - b);
  const callByStrike = new Map(chain.calls.map(c => [c.strike, c]));
  const putByStrike = new Map(chain.puts.map(c => [c.strike, c]));

  const atmStrike = allStrikes.reduce((prev, cur) =>
    Math.abs(cur - underlyingPrice) < Math.abs(prev - underlyingPrice) ? cur : prev,
    allStrikes[0] ?? 0
  );

  const bestStrikes = getBestStrikes(chain, underlyingPrice, tradeMode);
  const topPickStrike = getTopPickStrike(chain, underlyingPrice, tradeMode);

  const visibleStrikes = compact
    ? (() => {
        const idx = allStrikes.indexOf(atmStrike);
        return allStrikes.slice(Math.max(0, idx - 6), idx + 7);
      })()
    : allStrikes;

  return (
    <div className={`rounded-lg border border-border bg-card ${compact ? "" : "flex flex-col"}`}>
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`text-xs rounded px-2 py-0.5 font-semibold border ${dteBadgeClass(expInfo.dteCategory)}`}>
            {expInfo.dte === 0 ? "0DTE" : expInfo.dteCategory}
          </span>
          <span className="text-sm font-semibold text-foreground">{expInfo.label.split("(")[0].trim()}</span>
          {verdict && (
            <span className={`text-xs font-bold px-2 py-0.5 rounded border verdict-${verdict.verdict}`}>
              {verdict.verdict === "good" ? "✓ GOOD" : verdict.verdict === "questionable" ? "⚠ QUESTIONABLE" : "✗ SKIP"}
            </span>
          )}
          <span className="text-xs text-muted-foreground">
            ATM: <span className="text-foreground tabular font-semibold">${underlyingPrice.toFixed(2)}</span>
          </span>
        </div>
        {onClose && (
          <button onClick={onClose} className="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors">
            <X size={14} />
          </button>
        )}
      </div>

      {/* Trade mode hint */}
      {!compact && (
        <div className="px-3 py-1.5 bg-muted/30 border-b border-border flex items-center gap-2">
          <Info size={11} className="text-muted-foreground flex-shrink-0"/>
          <span className="text-xs text-muted-foreground">{getTradeModeHint(tradeMode, expInfo.dte)}</span>
        </div>
      )}

      {/* Verdict detail */}
      {verdict && !compact && (
        <div className={`px-3 py-1.5 border-b border-border verdict-${verdict.verdict} flex items-start gap-2`}>
          <AlertCircle size={11} className="flex-shrink-0 mt-0.5"/>
          <span className="text-xs leading-relaxed">{verdict.reason}</span>
        </div>
      )}

      {/* Legend */}
      {!compact && (
        <div className="px-3 py-1 border-b border-border flex items-center gap-4 text-xs text-muted-foreground">
          <span className="flex items-center gap-1"><span className="liq-dot liq-good"/>Liquid ≥65</span>
          <span className="flex items-center gap-1"><span className="liq-dot liq-ok"/>OK 40–64</span>
          <span className="flex items-center gap-1"><span className="liq-dot liq-bad"/>Thin &lt;40</span>
          <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={{background:"hsl(var(--color-highlight-atm)/0.3)"}}/>ATM strike</span>
          <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={{background:"hsl(var(--primary)/0.12)"}}/>Best strikes ({tradeMode})</span>
        </div>
      )}

      {/* Table */}
      <div className="chain-scroll" ref={scrollRef}>
        <table className="chain-table">
          <thead>
            <tr>
              <th className="calls-col text-right">Bid</th>
              <th className="calls-col text-right">Ask</th>
              <th className="calls-col text-right">Spread</th>
              <th className="calls-col text-right">Last</th>
              <th className="text-right">Vol</th>
              <th className="text-right">OI</th>
              <th className="text-right">IV</th>
              <th className="calls-col text-right">Δ</th>
              <th className="text-right">Γ</th>
              <th className="calls-col text-right">Liq/Θ</th>
              <th className="text-center" style={{ background: "hsl(var(--muted))" }}>Strike</th>
              <th className="puts-col text-right">Bid</th>
              <th className="puts-col text-right">Ask</th>
              <th className="puts-col text-right">Spread</th>
              <th className="puts-col text-right">Last</th>
              <th className="text-right">Vol</th>
              <th className="text-right">OI</th>
              <th className="text-right">IV</th>
              <th className="puts-col text-right">Δ</th>
              <th className="text-right">Γ</th>
              <th className="puts-col text-right">Liq/Θ</th>
            </tr>
            <tr>
              <th colSpan={10} className="text-center calls-col text-xs py-1" style={{background:"hsl(var(--color-calls) / 0.07)"}}>◀ CALLS</th>
              <th style={{background: "hsl(var(--muted))"}}></th>
              <th colSpan={10} className="text-center puts-col text-xs py-1" style={{background:"hsl(var(--color-puts) / 0.07)"}}>PUTS ▶</th>
            </tr>
          </thead>
          <tbody>
            {visibleStrikes.map(strike => (
              <OptionRow
                key={strike}
                strike={strike}
                call={callByStrike.get(strike)}
                put={putByStrike.get(strike)}
                underlyingPrice={underlyingPrice}
                isAtm={strike === atmStrike}
                isHighlighted={bestStrikes.has(strike) && strike !== atmStrike}
                isTopPick={strike === topPickStrike}
                onSelect={(c, type) => setSelectedContract({ contract: c, type })}
                atmRef={atmRef}
              />
            ))}
          </tbody>
        </table>
      </div>

      {selectedContract && !compact && (
        <ContractDetail
          contract={selectedContract.contract}
          type={selectedContract.type}
          call={callByStrike.get(selectedContract.contract.strike)}
          put={putByStrike.get(selectedContract.contract.strike)}
          underlyingPrice={underlyingPrice}
          onClose={() => setSelectedContract(null)}
          onSwitch={(c, t) => setSelectedContract({ contract: c, type: t })}
        />
      )}

      {compact && (
        <div className="px-3 py-1.5 border-t border-border text-xs text-muted-foreground">
          ±6 strikes around ATM. Switch to Chain View for full details.
        </div>
      )}
    </div>
  );
}

function getLimitPriceSuggestion(c: OptionContract): { price: string; rationale: string } {
  const mid = (c.bid + c.ask) / 2;
  // Very tight spread → mid is fine
  if (c.spreadPct <= 0.04) {
    return { price: fmt(mid), rationale: `Tight spread (${(c.spreadPct*100).toFixed(1)}%) — mid fill likely. Try limit at mid.` };
  }
  // Moderate spread → bid + 40% of spread (slightly aggressive vs mid)
  if (c.spreadPct <= 0.12) {
    const aggressive = c.bid + (c.ask - c.bid) * 0.40;
    return { price: fmt(aggressive), rationale: `Bid + 40% of spread. Better than mid — favors a fill while saving vs ask.` };
  }
  // Wide spread → bid + 30% (protect yourself, patient entry)
  const patient = c.bid + (c.ask - c.bid) * 0.30;
  return {
    price: fmt(patient),
    rationale: `Wide spread (${(c.spreadPct*100).toFixed(1)}%) — use a patient limit near bid+30%. Don't chase the ask.`,
  };
}

function ContractDetail({
  contract: c, type, call, put, underlyingPrice, onClose, onSwitch,
}: {
  contract: OptionContract; type: "call" | "put";
  call?: OptionContract; put?: OptionContract;
  underlyingPrice: number; onClose: () => void;
  onSwitch: (contract: OptionContract, type: "call" | "put") => void;
}) {
  const colorCls = type === "call" ? "calls-col" : "puts-col";
  const mid = (c.bid + c.ask) / 2;
  const intrinsic = type === "call"
    ? Math.max(0, underlyingPrice - c.strike)
    : Math.max(0, c.strike - underlyingPrice);
  const timeValue = Math.max(0, mid - intrinsic);
  const moneyness = type === "call"
    ? (underlyingPrice - c.strike) / c.strike
    : (c.strike - underlyingPrice) / c.strike;
  const limit = getLimitPriceSuggestion(c);

  return (
    <div className="px-3 py-2 border-t border-border bg-muted/20">
      <div className="flex items-center justify-between mb-2">
        {/* Call / Put toggle */}
        <div className="flex items-center gap-1.5">
          <div className="flex items-center rounded overflow-hidden border border-border text-xs font-semibold">
            <button
              onClick={() => call && onSwitch(call, "call")}
              disabled={!call}
              className={`px-2.5 py-0.5 transition-colors ${
                type === "call"
                  ? "bg-[hsl(var(--color-calls)/0.25)] calls-col"
                  : "bg-muted text-muted-foreground hover:bg-accent"
              } ${!call ? "opacity-30 cursor-not-allowed" : ""}`}
            >CALL</button>
            <button
              onClick={() => put && onSwitch(put, "put")}
              disabled={!put}
              className={`px-2.5 py-0.5 transition-colors ${
                type === "put"
                  ? "bg-[hsl(var(--color-puts)/0.25)] puts-col"
                  : "bg-muted text-muted-foreground hover:bg-accent"
              } ${!put ? "opacity-30 cursor-not-allowed" : ""}`}
            >PUT</button>
          </div>
          <span className={`text-xs font-bold ${colorCls}`}>${c.strike} — {c.contractSymbol}</span>
        </div>
        <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors"><X size={12}/></button>
      </div>
      <div className="grid grid-cols-4 gap-x-4 gap-y-1 text-xs">
        <div><span className="text-muted-foreground">Bid/Ask</span><br/><span className="tabular font-semibold">{fmt(c.bid)} / {fmt(c.ask)}</span></div>
        <div><span className="text-muted-foreground">Mid</span><br/><span className="tabular font-semibold">{fmt(mid)}</span></div>
        <div><span className="text-muted-foreground">Spread</span><br/>
          <span className={`tabular font-semibold ${c.spreadPct <= 0.05 ? "positive" : c.spreadPct <= 0.15 ? "" : "negative"}`}>
            {fmt(c.spread)} ({(c.spreadPct*100).toFixed(1)}%)
          </span>
        </div>
        <div><span className="text-muted-foreground">Last</span><br/><span className="tabular font-semibold">{fmt(c.lastPrice)}</span></div>
        <div><span className="text-muted-foreground">Volume</span><br/><span className="tabular font-semibold">{fmtK(c.volume)}</span></div>
        <div><span className="text-muted-foreground">Open Int.</span><br/><span className="tabular font-semibold">{fmtK(c.openInterest)}</span></div>
        <div><span className="text-muted-foreground">IV</span><br/><span className="tabular font-semibold">{fmtIV(c.impliedVolatility)}</span></div>
        <div><span className="text-muted-foreground">Moneyness</span><br/>
          <span className={`tabular font-semibold ${moneyness > 0 ? "positive" : moneyness < 0 ? "negative" : ""}`}>
            {moneyness > 0 ? "ITM" : moneyness < 0 ? "OTM" : "ATM"} ({(moneyness*100).toFixed(1)}%)
          </span>
        </div>
        <div><span className="text-muted-foreground">Delta (Δ)</span><br/><span className={`tabular font-semibold ${colorCls}`}>{fmt(c.delta, 4)}</span></div>
        <div><span className="text-muted-foreground">Gamma (Γ)</span><br/><span className="tabular font-semibold">{fmt(c.gamma, 5)}</span></div>
        <div><span className="text-muted-foreground">Theta (Θ/day)</span><br/>
          <span className={`tabular font-semibold ${c.theta < 0 ? "negative" : ""}`}>{fmt(c.theta, 4)}</span>
        </div>
        <div><span className="text-muted-foreground">Intrinsic</span><br/><span className="tabular font-semibold">{fmt(intrinsic)}</span></div>
        <div><span className="text-muted-foreground">Time Value</span><br/><span className="tabular font-semibold">{fmt(timeValue)}</span></div>
        <div>
          <span className="text-muted-foreground">Liq. Score</span><br/>
          <div className="flex items-center gap-1.5 mt-0.5">
            <div className="score-bar w-16">
              <div className="score-fill" style={{ width: `${c.liquidityScore}%`, background: liquidityBarColor(c.liquidityScore) }}/>
            </div>
            <span className={`font-bold tabular ${c.liquidityScore >= 65 ? "positive" : c.liquidityScore >= 40 ? "" : "negative"}`}>
              {c.liquidityScore}
            </span>
          </div>
        </div>
        <div><span className="text-muted-foreground">Breakeven</span><br/>
          <span className="tabular font-semibold">{type === "call" ? fmt(c.strike + mid) : fmt(c.strike - mid)}</span>
        </div>
      </div>
      {/* Limit price suggestion */}
      <div className="mt-2 pt-2 border-t border-border/60 flex items-start gap-2">
        <div className="flex-shrink-0 mt-0.5">
          <span style={{ fontSize: 10, background: "hsl(var(--primary)/0.15)", color: "hsl(var(--primary))", padding: "1px 5px", borderRadius: 3, fontWeight: 700, letterSpacing: "0.04em" }}>LIMIT</span>
        </div>
        <div className="text-xs">
          <span className="font-bold tabular text-foreground" style={{ fontSize: 13 }}>${limit.price}</span>
          <span className="text-muted-foreground ml-2">{limit.rationale}</span>
        </div>
      </div>
    </div>
  );
}

function ExpirySelector({
  expirations, selectedExp, compareExps, dteFilter,
  onSelect, onToggleCompare, onFilterChange,
}: {
  expirations: ExpirationInfo[]; selectedExp: ExpirationInfo | null;
  compareExps: ExpirationInfo[]; dteFilter: DteFilter;
  onSelect: (e: ExpirationInfo) => void; onToggleCompare: (e: ExpirationInfo) => void;
  onFilterChange: (f: DteFilter) => void;
}) {
  const filters: { label: string; value: DteFilter }[] = [
    { label: "All", value: "all" }, { label: "0DTE", value: "0dte" },
    { label: "Weekly", value: "weekly" }, { label: "Monthly", value: "monthly" },
    { label: "Quarterly", value: "quarterly" }, { label: "LEAPS", value: "leaps" },
  ];
  const filtered = dteFilter === "all" ? expirations : expirations.filter(e => e.dteCategory === dteFilter);

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 flex-wrap">
        {filters.map(f => (
          <button key={f.value} onClick={() => onFilterChange(f.value)} data-testid={`dte-filter-${f.value}`}
            className={`text-xs px-2.5 py-1 rounded font-medium transition-colors border ${
              dteFilter === f.value
                ? "bg-primary/20 text-primary border-primary/40"
                : "bg-muted text-muted-foreground border-border hover:bg-accent hover:text-foreground"
            }`}>
            {f.label}
          </button>
        ))}
        <span className="text-xs text-muted-foreground ml-1">{filtered.length} expiry{filtered.length !== 1 ? "ies" : ""}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {filtered.map(exp => {
          const isSelected = selectedExp?.date === exp.date;
          const isCompared = compareExps.some(e => e.date === exp.date);
          return (
            <div key={exp.date} className="flex items-center gap-0.5 group">
              <button onClick={() => onSelect(exp)} data-testid={`expiry-${exp.date}`}
                className={`exp-pill ${isSelected ? "selected" : "unselected"}`}>
                <span className={`inline-block text-xs px-1 rounded mr-1 ${dteBadgeClass(exp.dteCategory)}`}>
                  {exp.dte === 0 ? "0d" : `${exp.dte}d`}
                </span>
                {format(new Date(exp.date * 1000), "MMM d")}
              </button>
              <button onClick={() => onToggleCompare(exp)} data-testid={`compare-${exp.date}`}
                title={isCompared ? "Remove from compare" : "Add to compare"}
                className={`text-xs px-1 py-1 rounded border transition-colors ${
                  isCompared
                    ? "bg-blue-500/20 text-blue-400 border-blue-500/30"
                    : "bg-muted text-muted-foreground border-border opacity-0 group-hover:opacity-100 hover:bg-accent"
                }`}>
                <GitCompare size={10} />
              </button>
            </div>
          );
        })}
      </div>
      {filtered.length === 0 && <p className="text-xs text-muted-foreground">No expirations match this filter.</p>}
    </div>
  );
}

function QuoteBar({ ticker, response }: { ticker: string; response: OptionsResponse }) {
  const q = response.quote;
  const up = q.changePercent >= 0;
  return (
    <div className="flex items-center gap-4 flex-wrap">
      <div>
        <span className="text-lg font-bold text-foreground tabular">{ticker}</span>
        {q.shortName && q.shortName !== ticker && (
          <span className="text-xs text-muted-foreground ml-2">{q.shortName}</span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <span className="text-xl font-bold tabular">${q.price.toFixed(2)}</span>
        <span className={`flex items-center gap-0.5 text-sm font-semibold tabular ${up ? "positive" : "negative"}`}>
          {up ? <TrendingUp size={14}/> : <TrendingDown size={14}/>}
          {up ? "+" : ""}{q.change.toFixed(2)} ({up ? "+" : ""}{q.changePercent.toFixed(2)}%)
        </span>
      </div>
      <div className="text-xs text-muted-foreground flex items-center gap-3">
        <span>Vol: <span className="text-foreground tabular">{fmtK(q.volume)}</span></span>
        {q.marketCap && <span>Mkt Cap: <span className="text-foreground tabular">{fmtK(q.marketCap)}</span></span>}
        <span className="text-xs px-1.5 py-0.5 rounded bg-muted border border-border text-muted-foreground">
          {response.expirations.length} expiries
        </span>
      </div>
    </div>
  );
}

function TradeModeToggle({ mode, onChange }: { mode: TradeMode; onChange: (m: TradeMode) => void }) {
  const modes: { value: TradeMode; label: string; icon: JSX.Element; cls: string }[] = [
    { value: "momentum", label: "Momentum", icon: <Zap size={12}/>, cls: "mode-momentum" },
    { value: "swing", label: "Swing", icon: <BarChart2 size={12}/>, cls: "mode-swing" },
    { value: "moretime", label: "More Time", icon: <CalendarDays size={12}/>, cls: "mode-moretime" },
  ];
  return (
    <div className="flex items-center gap-1 bg-muted rounded-md p-0.5">
      {modes.map(m => (
        <button key={m.value} onClick={() => onChange(m.value)} data-testid={`mode-${m.value}`}
          className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded font-semibold transition-all ${
            mode === m.value ? `${m.cls} shadow-sm` : "text-muted-foreground hover:text-foreground"
          }`}>
          {m.icon}{m.label}
        </button>
      ))}
    </div>
  );
}

export function OptionsApp() {
  const [ticker, setTicker] = useState("");
  const [inputVal, setInputVal] = useState("");
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [selectedExp, setSelectedExp] = useState<ExpirationInfo | null>(null);
  const [compareExps, setCompareExps] = useState<ExpirationInfo[]>([]);
  const [dteFilter, setDteFilter] = useState<DteFilter>("all");
  const [tradeMode, setTradeMode] = useState<TradeMode>("swing");
  const [activeTab, setActiveTab] = useState<"chain" | "compare">("chain");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.classList.toggle("light", theme === "light");
  }, [theme]);

  const { data: optionsData, isLoading: loadingOptions, error: optionsError, refetch: refetchOptions } = useQuery<OptionsResponse>({
    queryKey: ["options", ticker],
    queryFn: () => apiFetch(`/api/options/${ticker}`),
    enabled: !!ticker,
    staleTime: 60_000,
    retry: 1,
  });

  const { data: chainData, isLoading: loadingChain, isFetching: fetchingChain } = useQuery<{ chain: OptionChain; underlyingPrice: number }>({
    queryKey: ["options", ticker, "chain", selectedExp?.date],
    queryFn: () => apiFetch(`/api/options/${ticker}/chain?expiration=${selectedExp!.date}`),
    enabled: !!ticker && !!selectedExp,
    staleTime: 30_000,
    retry: 1,
  });

  // Verdict computed synchronously — no extra API call
  const verdict: ChainVerdict | undefined = chainData
    ? computeVerdict(chainData.chain, chainData.underlyingPrice, tradeMode)
    : undefined;

  useEffect(() => {
    if (optionsData?.expirations.length && !selectedExp) {
      setSelectedExp(optionsData.expirations[0]);
    }
  }, [optionsData]);

  const handleSearch = useCallback(() => {
    const t = inputVal.trim().toUpperCase();
    if (!t) return;
    setSelectedExp(null);
    setCompareExps([]);
    setTicker(t);
  }, [inputVal]);

  const handleKeyDown = (e: React.KeyboardEvent) => { if (e.key === "Enter") handleSearch(); };

  const toggleCompare = (exp: ExpirationInfo) => {
    setCompareExps(prev => {
      const exists = prev.some(e => e.date === exp.date);
      if (exists) return prev.filter(e => e.date !== exp.date);
      if (prev.length >= 4) return [...prev.slice(1), exp];
      return [...prev, exp];
    });
    if (!compareExps.some(e => e.date === exp.date)) setActiveTab("compare");
  };

  const mainPanelData: ChainPanelData | null = chainData && selectedExp
    ? { expInfo: selectedExp, chain: chainData.chain, underlyingPrice: chainData.underlyingPrice, verdict }
    : null;

  return (
    <TooltipProvider delayDuration={300}>
      <div className="min-h-screen bg-background text-foreground" style={{ fontFamily: "'Geist', 'Inter', sans-serif" }}>
        {/* Header */}
        <header className="sticky top-0 z-20 border-b border-border bg-card/90 backdrop-blur">
          <div className="max-w-screen-2xl mx-auto px-4 py-2.5 flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <Logo />
              <span className="font-bold text-sm text-foreground hidden sm:block tracking-tight">OptionFlow</span>
            </div>
            <div className="flex items-center gap-1.5 flex-1 max-w-64">
              <div className="relative flex-1">
                <input
                  ref={inputRef}
                  type="text"
                  value={inputVal}
                  onChange={e => setInputVal(e.target.value.toUpperCase())}
                  onKeyDown={handleKeyDown}
                  placeholder="Ticker: SPY, TSLA…"
                  data-testid="ticker-input"
                  maxLength={10}
                  className="w-full bg-muted border border-border rounded-md pl-3 pr-8 py-1.5 text-sm font-semibold tracking-wider placeholder:text-muted-foreground placeholder:font-normal focus:outline-none focus:ring-1 focus:ring-ring"
                />
                <Search size={13} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"/>
              </div>
              <Button onClick={handleSearch} data-testid="search-btn" size="sm" disabled={!inputVal.trim()}
                className="h-8 px-3 bg-primary text-primary-foreground hover:bg-primary/90 font-semibold text-xs">
                Load
              </Button>
            </div>
            <TradeModeToggle mode={tradeMode} onChange={setTradeMode}/>
            {ticker && (
              <button onClick={() => refetchOptions()} data-testid="refresh-btn" disabled={loadingOptions}
                className="p-1.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors" title="Refresh">
                <RefreshCw size={14} className={loadingOptions ? "animate-spin" : ""}/>
              </button>
            )}
            <button onClick={() => setTheme(t => t === "dark" ? "light" : "dark")} data-testid="theme-toggle"
              className="p-1.5 ml-auto rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors">
              {theme === "dark" ? <Sun size={14}/> : <Moon size={14}/>}
            </button>
          </div>
          {optionsData && (
            <div className="max-w-screen-2xl mx-auto px-4 py-1.5 border-t border-border">
              <QuoteBar ticker={ticker} response={optionsData}/>
            </div>
          )}
        </header>

        <main className="max-w-screen-2xl mx-auto px-4 py-3 space-y-3">
          {!ticker && (
            <div className="flex flex-col items-center justify-center py-24 space-y-4 text-center">
              <Logo/>
              <div>
                <h2 className="text-lg font-semibold text-foreground">Enter a ticker to get started</h2>
                <p className="text-sm text-muted-foreground max-w-sm mt-1">
                  Search any U.S. equity ticker — SPY, TSLA, AAPL, NVDA — to load its live option chain and liquidity analysis.
                </p>
              </div>
              <div className="flex gap-2 flex-wrap justify-center">
                {["SPY", "QQQ", "TSLA", "AAPL", "NVDA", "AMZN"].map(t => (
                  <button key={t} onClick={() => { setInputVal(t); setTicker(t); }}
                    className="text-xs px-3 py-1.5 rounded-full border border-border bg-muted text-muted-foreground hover:bg-accent hover:text-foreground transition-colors tabular font-semibold">
                    {t}
                  </button>
                ))}
              </div>
            </div>
          )}

          {ticker && loadingOptions && (
            <div className="space-y-3 mt-4">
              <div className="skeleton h-6 w-48 rounded"/>
              <div className="skeleton h-4 w-full rounded"/>
              <div className="skeleton h-4 w-3/4 rounded"/>
              <div className="skeleton h-48 w-full rounded"/>
            </div>
          )}

          {optionsError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 flex items-center gap-2 text-sm text-destructive">
              <AlertCircle size={16} className="flex-shrink-0"/>
              <span>{(optionsError as any)?.message ?? "Failed to load options data. Check the ticker and try again."}</span>
            </div>
          )}

          {optionsData && (
            <div className="space-y-3">
              <div className="rounded-lg border border-border bg-card p-3 space-y-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Expirations</span>
                    {compareExps.length > 0 && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 border border-blue-500/30">
                        {compareExps.length} comparing
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <GitCompare size={11}/>
                    Hover expiry + click <GitCompare size={9} className="inline"/> to compare
                  </div>
                </div>
                <ExpirySelector
                  expirations={optionsData.expirations}
                  selectedExp={selectedExp}
                  compareExps={compareExps}
                  dteFilter={dteFilter}
                  onSelect={(e) => { setSelectedExp(e); setActiveTab("chain"); }}
                  onToggleCompare={toggleCompare}
                  onFilterChange={setDteFilter}
                />
              </div>

              <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "chain" | "compare")}>
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <TabsList className="bg-muted border border-border h-8">
                    <TabsTrigger value="chain" data-testid="tab-chain" className="text-xs h-7 px-3">Chain View</TabsTrigger>
                    <TabsTrigger value="compare" data-testid="tab-compare" className="text-xs h-7 px-3" disabled={compareExps.length === 0}>
                      Compare {compareExps.length > 0 ? `(${compareExps.length})` : ""}
                    </TabsTrigger>
                  </TabsList>
                  {mainPanelData?.verdict && activeTab === "chain" && (
                    <div className="flex items-center gap-2">
                      <span className={`text-sm font-bold px-3 py-1 rounded-md border verdict-${mainPanelData.verdict.verdict}`}>
                        {mainPanelData.verdict.verdict === "good" && "✓ GOOD"}
                        {mainPanelData.verdict.verdict === "questionable" && "⚠ QUESTIONABLE"}
                        {mainPanelData.verdict.verdict === "skip" && "✗ SKIP"}
                      </span>
                      <span className="text-xs text-muted-foreground">Liq: {mainPanelData.verdict.liquidityPct}% ATM</span>
                    </div>
                  )}
                </div>

                <TabsContent value="chain" className="mt-2">
                  {loadingChain || fetchingChain ? (
                    <div className="rounded-lg border border-border bg-card p-3 space-y-2">
                      <div className="skeleton h-6 w-40 rounded"/>
                      {Array.from({ length: 12 }).map((_, i) => (
                        <div key={i} className="skeleton rounded" style={{ height: "28px", opacity: 1 - i * 0.05 }}/>
                      ))}
                    </div>
                  ) : mainPanelData ? (
                    <ChainPanel data={mainPanelData} tradeMode={tradeMode}/>
                  ) : selectedExp ? (
                    <div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">Loading chain…</div>
                  ) : (
                    <div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">Select an expiration above to view the chain.</div>
                  )}
                </TabsContent>

                <TabsContent value="compare" className="mt-2">
                  <CompareView
                    ticker={ticker}
                    expirations={compareExps}
                    tradeMode={tradeMode}
                    underlyingPrice={optionsData.underlyingPrice}
                    onRemove={(exp) => setCompareExps(prev => prev.filter(e => e.date !== exp.date))}
                  />
                </TabsContent>
              </Tabs>
            </div>
          )}
        </main>

        <footer className="mt-8 border-t border-border px-4 py-3 text-center text-xs text-muted-foreground">
          Data sourced from Yahoo Finance. For educational use only. Not financial advice.
          <a href="https://www.perplexity.ai/computer" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline ml-2">
            Created with Perplexity Computer
          </a>
        </footer>
      </div>
    </TooltipProvider>
  );
}

function CompareView({ ticker, expirations, tradeMode, underlyingPrice, onRemove }: {
  ticker: string; expirations: ExpirationInfo[]; tradeMode: TradeMode;
  underlyingPrice: number; onRemove: (e: ExpirationInfo) => void;
}) {
  if (expirations.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card px-4 py-12 text-center">
        <GitCompare size={32} className="text-muted-foreground mx-auto mb-3"/>
        <p className="text-sm text-muted-foreground">Hover any expiry pill and click <GitCompare size={12} className="inline mx-1"/> to add it here.</p>
        <p className="text-xs text-muted-foreground mt-1">Compare up to 4 expirations side by side.</p>
      </div>
    );
  }
  return (
    <div className="compare-grid">
      {expirations.map(exp => (
        <ComparePanel key={exp.date} ticker={ticker} expInfo={exp} underlyingPrice={underlyingPrice} tradeMode={tradeMode} onRemove={() => onRemove(exp)}/>
      ))}
    </div>
  );
}

function ComparePanel({ ticker, expInfo, underlyingPrice, tradeMode, onRemove }: {
  ticker: string; expInfo: ExpirationInfo; underlyingPrice: number; tradeMode: TradeMode; onRemove: () => void;
}) {
  const { data, isLoading } = useQuery<{ chain: OptionChain; underlyingPrice: number }>({
    queryKey: ["options", ticker, "chain", expInfo.date],
    queryFn: () => apiFetch(`/api/options/${ticker}/chain?expiration=${expInfo.date}`),
    staleTime: 60_000,
    retry: 1,
  });

  if (isLoading) return (
    <div className="rounded-lg border border-border bg-card p-3 space-y-2">
      <div className="skeleton h-5 w-40 rounded"/>
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="skeleton h-6 rounded" style={{ opacity: 1 - i * 0.08 }}/>
      ))}
    </div>
  );
  if (!data) return null;

  const verdict = computeVerdict(data.chain, data.underlyingPrice, tradeMode);

  return (
    <ChainPanel
      data={{ expInfo, chain: data.chain, underlyingPrice: data.underlyingPrice, verdict }}
      tradeMode={tradeMode}
      onClose={onRemove}
      compact
    />
  );
}
