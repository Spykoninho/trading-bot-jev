import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERT_REPEAT_MS, appendWait, cashProblem, decideAll, isList, journal, latest, restoreState, shouldAlert, staleState, state, type Wait } from "../src/bot.js";
import { resetBrokerCache } from "../src/broker.js";
import type { Judgment } from "../src/brain.js";
import { config } from "../src/config.js";
import { newPortfolio } from "../src/portfolio.js";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const judgment = (title: string, age = 0): Judgment => ({
  headline: { title, source: "CoinDesk", publishedAt: hoursAgo(age) },
  asset: "BTC",
  assetConfidence: 0.9,
  sentiment: 0.5,
  sentimentConfidence: 0.8,
  material: 0.8,
  regulatoryRisk: 0.1,
});

describe("latest", () => {
  it("keeps one entry per publication, the most recent first", () => {
    const kept = latest([judgment("a", 2), judgment("b", 1), judgment("a", 2)], NOW);
    expect(kept.map((j) => j.headline.title)).toEqual(["b", "a"]);
  });

  it("drops the headlines older than the window the backtest uses too", () => {
    const window = config.news.windowMs / 3_600_000;
    const kept = latest([judgment("frais", window - 1), judgment("périmé", window + 1)], NOW);
    expect(kept.map((j) => j.headline.title)).toEqual(["frais"]);
  });

  it("caps the number kept, whatever the window, as a memory guard", () => {
    const many = Array.from({ length: config.news.maxKept + 50 }, (_, i) => judgment(`t${i}`, i / 3600));
    expect(latest(many, NOW)).toHaveLength(config.news.maxKept);
  });
});

describe("shouldAlert", () => {
  it("logs the same message at most once per ten minutes", () => {
    const seen = new Map<string, number>();
    expect(shouldAlert(seen, "flux coupé", NOW)).toBe(true);
    expect(shouldAlert(seen, "flux coupé", NOW + ALERT_REPEAT_MS - 1)).toBe(false);
    expect(shouldAlert(seen, "flux coupé", NOW + ALERT_REPEAT_MS)).toBe(true);
  });

  it("never silences a different message", () => {
    const seen = new Map<string, number>();
    expect(shouldAlert(seen, "flux coupé", NOW)).toBe(true);
    expect(shouldAlert(seen, "ordre refusé", NOW)).toBe(true);
  });
});

describe("staleState", () => {
  const symbols = ["BTC-EUR", "ETH-EUR"];

  it("archives a state saved in another currency", () => {
    expect(staleState({ quote: "USDT", active: ["BTCUSDT"] }, "EUR", symbols)).toBe(true);
  });

  it("archives a state whose symbols are no longer those of the configuration", () => {
    expect(staleState({ active: ["BTCUSDT"] }, "EUR", symbols)).toBe(true);
  });

  it("keeps a state that matches the current currency and symbols", () => {
    expect(staleState({ quote: "EUR", active: ["BTC-EUR"] }, "EUR", symbols)).toBe(false);
  });
});

describe("appendWait", () => {
  const wait = (symbol: string, h: number, reason = "attente"): Wait => ({ time: hoursAgo(h), symbol, price: 100, reason });

  it("merges the successive waits of an asset into one run that remembers when it started", () => {
    const waits = [wait("BTC-EUR", 8), wait("BTC-EUR", 4), wait("BTC-EUR", 0, "dernière")].reduce<Wait[]>((acc, w) => appendWait(acc, [], w), []);
    expect(waits).toEqual([{ ...wait("BTC-EUR", 0, "dernière"), since: hoursAgo(8), count: 3 }]);
  });

  it("starts a new run once an order has been placed on the asset", () => {
    let waits = appendWait([], [], wait("BTC-EUR", 8));
    waits = appendWait(waits, [{ time: hoursAgo(6), symbol: "BTC-EUR" }], wait("BTC-EUR", 4));
    expect(waits.map((w) => [w.since, w.count])).toEqual([
      [hoursAgo(8), 1],
      [hoursAgo(4), 1],
    ]);
  });

  it("keeps one run per asset, unaffected by the orders of another asset", () => {
    let waits = appendWait([], [], wait("BTC-EUR", 8));
    waits = appendWait(waits, [], wait("ETH-EUR", 8));
    waits = appendWait(waits, [{ time: hoursAgo(6), symbol: "ETH-EUR" }], wait("BTC-EUR", 4));
    expect(waits.map((w) => [w.symbol, w.count])).toEqual([
      ["ETH-EUR", 1],
      ["BTC-EUR", 2],
    ]);
  });
});

describe("journal", () => {
  it("lists orders and wait runs newest first, flagging the run still in progress", () => {
    const trade = { time: hoursAgo(6), symbol: "BTC-EUR", side: "BUY" as const, qty: 1, price: 100, usdt: 100, fee: 0, reason: "achat" };
    const waits: Wait[] = [
      { time: hoursAgo(8), symbol: "BTC-EUR", price: 90, reason: "a", since: hoursAgo(20), count: 4 },
      { time: hoursAgo(0), symbol: "BTC-EUR", price: 110, reason: "b", since: hoursAgo(4), count: 2 },
    ];
    expect(journal([trade], waits).map((e) => [e.side, "open" in e ? e.open : null])).toEqual([
      ["HOLD", true],
      ["BUY", null],
      ["HOLD", false],
    ]);
  });
});

describe("isList", () => {
  it("accepts the dashboard lists and rejects inherited object keys", () => {
    expect(["journal", "news", "events"].every(isList)).toBe(true);
    expect(["constructor", "__proto__", "toString", "waits"].some(isList)).toBe(false);
  });
});

const SYMBOL = config.symbols[0]!;

function resetState(): void {
  Object.assign(state, { portfolio: newPortfolio(1000), active: [SYMBOL], judgments: [], waits: [], lastCandle: {}, decided: {}, prices: {}, closes: {}, signals: {}, unavailable: {}, desynced: null, alerts: [], feedAt: 0 });
}

describe("cashProblem", () => {
  const traded = (cash: number) => ({ ...newPortfolio(1000), cash, totals: { closed: 3, wins: 0, realized: cash - 1000, fees: 1 } });

  it("accepts an account that lost exactly what the bot lost", () => {
    expect(cashProblem(traded(950), 950, 1000)).toBeNull();
  });

  it("tolerates the small gap between simulated and real slippage", () => {
    expect(cashProblem(traded(950), 940, 1000)).toBeNull();
  });

  it("reports an account holding clearly less than the bot believes", () => {
    expect(cashProblem(traded(950), 700, 1000)).toMatch(/700\.00/);
  });

  it("requires the full capital before the first order", () => {
    expect(cashProblem(newPortfolio(1000), 999, 1000)).toMatch(/999\.00/);
    expect(cashProblem(newPortfolio(1000), 1000, 1000)).toBeNull();
  });

  it("never asks for more than the declared capital, even after gains", () => {
    expect(cashProblem(traded(1300), 1250, 1000)).toBeNull();
  });
});

describe("restoreState", () => {
  let dir: string;
  let file: string;
  // Format écrit par la version en production : pas de champ `decided`
  const production = (over: Record<string, unknown> = {}) => ({
    quote: config.quote,
    portfolio: { ...newPortfolio(1000), cash: 700, positions: { [SYMBOL]: { symbol: SYMBOL, qty: 0.004, entryPrice: 75_000, entryTime: hoursAgo(10), cost: 300, exchangeQty: 0.004 } } },
    active: [SYMBOL],
    judgments: [],
    seen: ["a"],
    waits: [],
    lastCandle: { [SYMBOL]: 123 },
    ...over,
  });

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    resetState();
    dir = await mkdtemp(join(tmpdir(), "bot-state-"));
    file = join(dir, "state.json");
  });
  afterEach(() => vi.restoreAllMocks());

  it("resumes a state written by the version in production", async () => {
    await writeFile(file, JSON.stringify(production()));
    await restoreState(file, true);
    expect(state.portfolio.cash).toBe(700);
    expect(state.portfolio.positions[SYMBOL]!.exchangeQty).toBe(0.004);
    expect(state.lastCandle).toEqual({ [SYMBOL]: 123 });
    expect(state.decided).toEqual({});
  });

  it("starts fresh when no state was ever written", async () => {
    await restoreState(file, true);
    expect(state.portfolio.cash).toBe(1000);
  });

  it("refuses to start in real mode on a damaged state, and leaves the file in place", async () => {
    const damaged = JSON.stringify(production()).slice(0, -40);
    await writeFile(file, damaged);
    await expect(restoreState(file, true)).rejects.toThrow(/illisible/);
    expect(await readFile(file, "utf8")).toBe(damaged);
  });

  it("archives a damaged state in paper mode and says so", async () => {
    await writeFile(file, "{");
    await restoreState(file, false);
    expect(await readdir(dir)).toEqual([expect.stringMatching(/^state\..*\.bak\.json$/)]);
    expect(state.alerts.map((a) => a.message).join()).toMatch(/illisible/);
    expect(state.portfolio.cash).toBe(1000);
  });

  it("refuses to forget positions held on the exchange when the currency changes", async () => {
    await writeFile(file, JSON.stringify(production({ quote: "XXX" })));
    await expect(restoreState(file, true)).rejects.toThrow(/positions/);
    expect(await readdir(dir)).toEqual(["state.json"]);
  });
});

describe("decideAll", () => {
  const CANDLE = 14_400_000;
  const rising = Array.from({ length: 500 }, (_, i) => 100 + i);
  const scare = (): Judgment => ({ ...judgment("ban"), headline: { title: "ban", source: "CoinDesk", publishedAt: new Date().toISOString() }, asset: "crypto", sentiment: 0, regulatoryRisk: 1 });
  const feed = (candle: number) => {
    state.lastCandle[SYMBOL] = candle;
    state.closes[SYMBOL] = rising;
    state.prices[SYMBOL] = 599;
    state.feedAt = Date.now();
  };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    resetState();
  });
  afterEach(() => {
    config.exchange = null;
    resetBrokerCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("decides once per closed candle: news fading within the candle changes nothing until the next close", () => {
    feed(CANDLE);
    state.judgments = [scare()];
    decideAll();
    expect(state.portfolio.trades).toHaveLength(0);

    state.judgments = [];
    decideAll();
    expect(state.portfolio.trades).toHaveLength(0);

    feed(2 * CANDLE);
    decideAll();
    expect(state.portfolio.trades.map((t) => t.side)).toEqual(["BUY"]);
  });

  it("retries on the next pass when the price feed was stale at the close", () => {
    feed(CANDLE);
    state.feedAt = 0;
    decideAll();
    expect(state.portfolio.trades).toHaveLength(0);

    state.feedAt = Date.now();
    decideAll();
    expect(state.portfolio.trades.map((t) => t.side)).toEqual(["BUY"]);
  });

  it("journals one wait per closed candle, not one per pass", () => {
    feed(CANDLE);
    state.judgments = [scare()];
    decideAll();
    decideAll();
    expect(state.waits.map((w) => w.count)).toEqual([1]);
    feed(2 * CANDLE);
    decideAll();
    expect(state.waits.map((w) => w.count)).toEqual([2]);
  });

  it("remembers what a partially filled real buy actually bought, so it can be sold", async () => {
    config.exchange = { key: "k", secret: "s", operatorId: 1, real: true };
    const market = { market: SYMBOL, status: "trading", quantityDecimals: 8, notionalDecimals: 2, minOrderInBaseAsset: "0", minOrderInQuoteAsset: "5" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url.includes("/markets") ? market : url.includes("/time") ? { time: Date.now() } : { orderId: "o", status: "canceled", filledAmount: "0.25", filledAmountQuote: "150" };
        return new Response(JSON.stringify(body));
      }),
    );
    feed(CANDLE);
    decideAll();
    await vi.waitFor(() => expect(state.desynced).toMatch(/partiellement/));
    expect(state.portfolio.positions[SYMBOL]!.exchangeQty).toBe(0.25);
  });
});
