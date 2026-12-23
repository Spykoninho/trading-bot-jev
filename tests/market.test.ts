import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchCandleAt, fetchCandles, fetchHistory, RECONNECT, reconnectDelay, SILENCE_MS, startPriceFeed, tickerPrice } from "../src/market.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const row = (time: number, close: number) => [time, String(close), String(close + 1), String(close - 1), String(close), "1"];

describe("fetchCandles", () => {
  it("names the market and the HTTP status when Bitvavo refuses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 451, statusText: "Unavailable For Legal Reasons" })));
    await expect(fetchCandles("BTC-EUR", "4h")).rejects.toThrow(/BTC-EUR 4h : HTTP 451/);
  });

  it("maps rows to numeric candles and puts them back in chronological order", async () => {
    // Bitvavo répond de la plus récente à la plus ancienne
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([row(120_000, 3), row(60_000, 2)]), { status: 200 })));
    expect(await fetchCandles("BTC-EUR", "1m", 2)).toEqual([
      { time: 60_000, open: 2, high: 3, low: 1, close: 2 },
      { time: 120_000, open: 3, high: 4, low: 2, close: 3 },
    ]);
  });
});

describe("fetchCandleAt", () => {
  it("takes the last candle at or before the target minute, since Bitvavo skips minutes without a trade", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([row(300_000, 9), row(120_000, 3)]), { status: 200 })));
    expect((await fetchCandleAt("BTC-EUR", "1m", 240_000))?.close).toBe(3);
  });

  it("returns nothing when no candle precedes the target", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
    expect(await fetchCandleAt("BTC-EUR", "1m", 240_000)).toBeUndefined();
  });
});

describe("fetchHistory", () => {
  it("walks backwards with `end` until it covers the period, without duplicating the joins", async () => {
    const step = 14_400_000;
    const now = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const end = Number(new URL(String(url)).searchParams.get("end")) || now;
        // Trois bougies par page, de plus en plus anciennes
        return new Response(JSON.stringify([2, 1, 0].map((i) => row(end - (3 - i) * step, 100 + i))), { status: 200 });
      }),
    );
    const candles = await fetchHistory("BTC-EUR", "4h", 1 / 365);
    expect(candles.length).toBeGreaterThan(0);
    expect(new Set(candles.map((c) => c.time)).size).toBe(candles.length);
    expect([...candles].sort((a, b) => a.time - b.time)).toEqual(candles);
  });
});

describe("reconnectDelay", () => {
  it("doubles the delay at each attempt and caps it", () => {
    expect(reconnectDelay(0, () => 1)).toBe(RECONNECT.min);
    expect(reconnectDelay(1, () => 1)).toBe(2 * RECONNECT.min);
    expect(reconnectDelay(3, () => 1)).toBe(8 * RECONNECT.min);
    expect(reconnectDelay(20, () => 1)).toBe(RECONNECT.max);
  });

  it("keeps a jitter between half and full delay", () => {
    expect(reconnectDelay(2, () => 0)).toBe(2000);
    expect(reconnectDelay(2, () => 0.999)).toBeLessThanOrEqual(4000);
    const spread = Array.from({ length: 50 }, () => reconnectDelay(4));
    expect(Math.min(...spread)).toBeGreaterThanOrEqual(8000);
    expect(Math.max(...spread)).toBeLessThanOrEqual(16_000);
  });
});

describe("tickerPrice", () => {
  it("prend le milieu du carnet quand il est disponible", () => {
    expect(tickerPrice({ last: "81251", bid: "81265", ask: "81285" })).toBe(81275);
  });
  it("retombe sur le dernier échange sans carnet exploitable", () => {
    expect(tickerPrice({ last: "81251" })).toBe(81251);
    expect(tickerPrice({ last: "81251", bid: "0", ask: "81285" })).toBe(81251);
    expect(tickerPrice({})).toBeNull();
  });
});

describe("startPriceFeed", () => {
  // Connexion à moitié morte : `close` ne déclenche jamais `onclose`, comme un lien coupé sans fermeture
  class FakeSocket {
    static all: FakeSocket[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor() {
      FakeSocket.all.push(this);
    }
    send() {}
    close() {}
    tick(last: string) {
      this.onmessage?.({ data: JSON.stringify({ event: "ticker24h", data: [{ market: "BTC-EUR", last }] }) });
    }
  }

  const start = () => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const prices: number[] = [];
    const status: boolean[] = [];
    startPriceFeed(["BTC-EUR"], (_, price) => prices.push(price), (up) => status.push(up));
    return { prices, status };
  };

  it("reopens a connection that went silent without closing", () => {
    const { prices, status } = start();
    FakeSocket.all[0]!.tick("100");
    vi.advanceTimersByTime(SILENCE_MS + RECONNECT.min);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1]!.tick("101");
    expect(prices).toEqual([100, 101]);
    expect(status).toEqual([false, true]);
  });

  it("keeps a connection that is still talking", () => {
    const { status } = start();
    for (let i = 0; i < 5; i++) {
      FakeSocket.all[0]!.tick("100");
      vi.advanceTimersByTime(SILENCE_MS - 1000);
    }
    expect(FakeSocket.all).toHaveLength(1);
    expect(status).toEqual([]);
  });

  it("opens a single replacement when the silent connection finally closes", () => {
    start();
    vi.advanceTimersByTime(SILENCE_MS);
    FakeSocket.all[0]!.onclose?.();
    vi.advanceTimersByTime(RECONNECT.max);
    expect(FakeSocket.all).toHaveLength(2);
  });
});
