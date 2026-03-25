import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Minimal stub to keep drizzle/storage happy (app is stateless)
export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
});

export const insertUserSchema = createInsertSchema(users).omit({ id: true });
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

// ─── Options Domain Types ─────────────────────────────────────────────────────

export interface OptionContract {
  contractSymbol: string;
  strike: number;
  currency: string;
  lastPrice: number;
  change: number;
  percentChange: number;
  volume: number;
  openInterest: number;
  bid: number;
  ask: number;
  contractSize: string;
  expiration: number;
  lastTradeDate: number;
  impliedVolatility: number;
  inTheMoney: boolean;
  // Computed
  spread: number;
  spreadPct: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  liquidityScore: number;
}

export interface OptionChain {
  calls: OptionContract[];
  puts: OptionContract[];
  expirationDate: number;
  hasMiniOptions: boolean;
}

export interface StockQuote {
  ticker: string;
  price: number;
  change: number;
  changePercent: number;
  volume: number;
  marketCap?: number;
  shortName?: string;
}

export interface ExpirationInfo {
  date: number;
  label: string;
  dte: number;
  dteCategory: "0dte" | "weekly" | "monthly" | "quarterly" | "leaps";
}

export interface OptionsResponse {
  quote: StockQuote;
  expirations: ExpirationInfo[];
  chain?: OptionChain;
  underlyingPrice: number;
}

export interface ChainVerdict {
  verdict: "good" | "questionable" | "skip";
  reason: string;
  liquidityPct: number;
}
