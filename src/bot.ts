import { rename } from "node:fs/promises";
import { backtest, type BacktestResult } from "./backtest.js";
import { judgeHeadlines, type Judgment } from "./brain.js";
import { accountBalances, BuyIncompleteError, marketBuy, marketSell, SellIncompleteError, symbolFilters } from "./broker.js";
import { config } from "./config.js";
import { loadArchive } from "./history.js";
import { fetchCandleAt, fetchCandles, fetchHistory, startPriceFeed } from "./market.js";
import { dueReadings, isImpactful, isStrong, matchRule, scoreboard, track, type TrackedEvent } from "./events.js";
import { SOURCES, headlineKey, type Source } from "./news.js";
import { buy, close, equity, holdValue, MIN_NOTIONAL, newPortfolio, recordEquity, startHold, stats, totalsFrom, type Portfolio, type Position, type Trade } from "./portfolio.js";
import { readJson, saveJson } from "./store.js";
import { baseOf, decide, type Decision } from "./strategy.js";

const STATE_FILE = "data/state.json";
const EVENTS_FILE = "data/events.json";
const MAX_SEEN = 3000;
const MAX_EVENTS = 5000;
const MAX_WAITS = 300;
// Taille d'une page des listes de l'interface, et des points d'equity envoyés à l'ouverture (un jour de relevés minute)
export const PAGE = 30;
export const HISTORY_PAGE = 1440;
// Au-delà, le prix en direct n'est plus fiable : aucun ordre n'est exécuté
const STALE_FEED_MS = 30_000;
// Premier passage sur une source : seuls les titres les plus récents sont jugés, le reste du flux est marqué comme vu
const FIRST_PASS_JUDGED = 10;

export const state = {
  portfolio: newPortfolio(config.startCash),
  // Actifs sur lesquels cette simulation investit, choisis à son lancement
  active: [...config.symbols],
  judgments: [] as Judgment[],
  // Publications déjà jugées (titre + date de parution), toutes sources confondues : jamais rejugées ni recomptées
  seen: [] as string[],
  events: [] as TrackedEvent[],
  // « Attendre » est aussi une décision : les attentes successives d'un actif sans ordre entre elles forment une seule entrée
  waits: [] as Wait[],
  lastCandle: {} as Record<string, number>,
  // Dernière bougie pour laquelle la décision est prise : une seule par clôture, comme dans le backtest
  decided: {} as Record<string, number>,
  prices: {} as Record<string, number>,
  closes: {} as Record<string, number[]>,
  signals: {} as Record<string, Decision>,
  // Symboles dont les bougies ne se chargent plus, avec la raison : le bot continue sans eux
  unavailable: {} as Record<string, string>,
  // Portefeuille papier et compte Bitvavo ne correspondent plus : à traiter à la main
  desynced: null as string | null,
  // Journal des erreurs et avertissements montré dans l'interface
  alerts: [] as Alert[],
  feedAt: 0,
};

export type Alert = { id: number; time: number; level: "error" | "warn" | "info"; message: string };

// `time` = dernière attente, `since` = première de la série, `count` = nombre de réévaluations sans ordre
export type Wait = { time: string; symbol: string; price: number; reason: string; since?: string; count?: number };

// Pure : prolonge la série d'attente de l'actif tant qu'aucun ordre ne l'a interrompue, sinon en ouvre une nouvelle
export function appendWait(waits: Wait[], trades: Pick<Trade, "time" | "symbol">[], entry: Wait, max = MAX_WAITS): Wait[] {
  let i = waits.length - 1;
  while (i >= 0 && waits[i]!.symbol !== entry.symbol) i--;
  const prev = waits[i];
  if (prev && !trades.some((t) => t.symbol === entry.symbol && t.time > prev.time)) {
    const run = { ...entry, since: prev.since ?? prev.time, count: (prev.count ?? 1) + 1 };
    return [...waits.slice(0, i), ...waits.slice(i + 1), run];
  }
  return [...waits, { ...entry, since: entry.time, count: 1 }].slice(-max);
}

// Journal affiché : les ordres, et entre eux une ligne par série d'attente ; `open` = série toujours en cours
export function journal(trades: Trade[], waits: Wait[]) {
  const runs = waits.map((w) => ({ ...w, side: "HOLD" as const, open: !trades.some((t) => t.symbol === w.symbol && t.time > w.time) }));
  return [...trades, ...runs].sort((a, b) => b.time.localeCompare(a.time));
}

const MAX_ALERTS = 100;
// Anti-répétition : un même message n'est journalisé qu'une fois par tranche de 10 min
export const ALERT_REPEAT_MS = 600_000;

// Pure : décide si ce message doit être journalisé maintenant, et note son passage
export function shouldAlert(seen: Map<string, number>, message: string, now: number, everyMs = ALERT_REPEAT_MS): boolean {
  if (now - (seen.get(message) ?? -Infinity) < everyMs) return false;
  seen.set(message, now);
  return true;
}

const alertSeen = new Map<string, number>();
let alertId = 0;

// Toute erreur ou anomalie passe par ici : l'interface lit `alerts` dans view()
export function alert(level: Alert["level"], message: string, now = Date.now()): void {
  if (!shouldAlert(alertSeen, message, now)) return;
  state.alerts = [...state.alerts, { id: ++alertId, time: now, level, message }].slice(-MAX_ALERTS);
  (level === "error" ? console.error : console.warn)(message);
  emit("alerts", state.alerts);
}

// Bus d'événements minimal : le serveur y abonne chaque client SSE
type Listener = (event: string, data: unknown) => void;
const listeners = new Set<Listener>();
const emit: Listener = (event, data) => listeners.forEach((fn) => fn(event, data));

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Rien n'est écrit tant que l'état enregistré n'a pas été relu : on n'écrase jamais un fichier qu'on n'a pas su charger
let restored = false;
let saving: Promise<unknown> = Promise.resolve();

// Écritures l'une après l'autre : la minuterie et un ordre peuvent tomber en même temps
function persist(): Promise<void> {
  if (!restored) return Promise.resolve();
  const write = async () => {
    const { portfolio, active, judgments, seen, waits, lastCandle, decided } = state;
    // `quote` sert de marqueur de devise : un état écrit dans une autre devise est archivé au chargement
    await saveJson(STATE_FILE, { quote: config.quote, portfolio, active, judgments, seen, waits, lastCandle, decided });
    await saveJson(EVENTS_FILE, state.events);
  };
  const done = saving.then(write);
  saving = done.catch(() => {});
  return done;
}

// Le drapeau part avec l'instantané poussé chaque seconde : l'interface l'affiche en évidence
function desync(message: string): void {
  state.desynced = message;
  alert("error", `Désynchronisation entre le portefeuille du bot et le compte Bitvavo : ${message}`);
}

const reported: Record<string, number> = {};

// Journal visible dans l'interface ; un même motif n'y est répété qu'une fois par minute
function logWait(symbol: string, price: number, reason: string, key = reason): void {
  if (Date.now() - (reported[`${symbol}|${key}`] ?? 0) < 60_000) return;
  reported[`${symbol}|${key}`] = Date.now();
  alert("warn", `${symbol} : ${reason}`);
  state.waits = appendWait(state.waits, state.portfolio.trades, { time: new Date().toISOString(), symbol, price, reason });
  emit("journal", page("journal"));
}

// Prix d'exécution : jamais le dernier prix connu ni une clôture de bougie, uniquement un flux temps réel frais
function executionPrice(symbol: string): number | null {
  if (Date.now() - state.feedAt > STALE_FEED_MS) return null;
  return state.prices[symbol] ?? null;
}

// Identifiant stable dérivé de l'ordre papier : rejouer le même ordre ne le duplique pas chez Bitvavo
const orderId = (trade: Trade) => `jev-${trade.side === "BUY" ? "b" : "s"}-${trade.symbol}-${Date.parse(trade.time).toString(36)}`.slice(0, 36);

// Réplique l'ordre papier sur l'exchange ; on retient la quantité réellement achetée pour revendre exactement celle-là
function mirror(trade: Trade, position?: Position): void {
  if (!config.exchange) return;
  const id = orderId(trade);
  if (trade.side === "BUY") {
    const keep = (qty: number) => {
      if (position) position.exchangeQty = qty;
      void safely(persist);
    };
    marketBuy(trade.symbol, trade.usdt, id).then(keep, (err: Error) => {
      if (!(err instanceof BuyIncompleteError)) return desync(`achat ${trade.symbol} non passé sur Bitvavo (${err.message}) : le bot compte une position que le compte ne détient pas`);
      // Achat partiel : seule la quantité reçue sera revendue
      keep(err.qty);
      desync(err.message);
    });
    return;
  }
  if (!trade.exchangeQty) return void desync(`vente ${trade.symbol} sans quantité connue sur Bitvavo : la position n'y avait pas été achetée`);
  marketSell(trade.symbol, trade.exchangeQty, trade.price, id).catch((err: Error) => {
    // Vente partielle : le reliquat reste détenu sur le compte, on le garde attaché à l'ordre
    if (err instanceof SellIncompleteError) {
      trade.exchangeQty = err.result.remaining;
      return desync(`vente ${trade.symbol} partiellement exécutée sur Bitvavo : ${err.result.executedQty} vendus, ${err.result.remaining} encore détenus`);
    }
    desync(`vente ${trade.symbol} non exécutée sur Bitvavo (${err.message})`);
  });
}

// Renvoie false si l'ordre est reporté faute de prix frais : la décision de cette bougie reste à prendre
function act(decision: Decision): boolean {
  if (decision.action === "HOLD") return true;
  const price = executionPrice(decision.symbol);
  if (price === null) {
    logWait(decision.symbol, decision.price, "ordre reporté à la passe suivante : flux de prix périmé", "flux");
    return false;
  }

  const total = equity(state.portfolio, state.prices);
  const order = { symbol: decision.symbol, price, fee: config.fee, slippageBps: config.slippageBps, reason: decision.reason };
  // Hors réserve événementielle, le capital est réparti à parts égales entre les actifs de la simulation
  const usdt = (total * (1 - config.eventReserve)) / state.active.length;
  const floor = total * config.eventReserve;
  const trade = decision.action === "BUY" ? buy(state.portfolio, { ...order, usdt, floor }) : close(state.portfolio, order);
  if (trade) {
    announce(trade);
    return true;
  }

  const free = state.portfolio.cash - floor;
  const why =
    decision.action === "SELL"
      ? "vente refusée : aucune position de tendance ouverte"
      : state.portfolio.positions[decision.symbol]
        ? "achat refusé : déjà en position sur cet actif"
        : `achat refusé : ${usdt.toFixed(2)} ${config.quote} demandés, ${free.toFixed(2)} disponibles hors réserve, minimum ${MIN_NOTIONAL}`;
  logWait(decision.symbol, price, why, "refus");
  return true;
}

function announce(trade: Trade): void {
  console.log(`${trade.side} ${trade.symbol} ${trade.usdt.toFixed(2)} ${config.quote} @ ${trade.price} — ${trade.reason}`);
  mirror(trade, Object.values(state.portfolio.positions).find((pos) => pos.entryTime === trade.time));
  // Sans attendre la minuterie : un redémarrage juste après l'ordre ne doit pas l'oublier
  void safely(persist);
  emit("trade", trade);
  emit("journal", page("journal"));
}

// Circuit immédiat : n'attend pas la clôture d'une bougie 4 h, agit dès qu'un événement capté en direct déclenche une règle
function react(event: TrackedEvent): void {
  const rule = matchRule(event, config.eventRules);
  if (!rule || !state.active.includes(event.symbol)) return;
  const price = executionPrice(event.symbol);
  if (price === null) return logWait(event.symbol, event.priceAtSeen, `événement « ${rule.name} » ignoré : flux de prix périmé`, "flux");

  const reason = `événement : ${rule.name}`;
  const order = { symbol: event.symbol, book: "event" as const, price, fee: config.fee, slippageBps: config.slippageBps, reason };
  const exitAt = new Date(Date.now() + rule.holdMin * 60_000).toISOString();
  // La poche événementielle puise dans la réserve : pas de plancher de cash ici
  const usdt = equity(state.portfolio, state.prices) * rule.share;
  const trade = buy(state.portfolio, { ...order, usdt, exitAt });
  if (trade) return announce(trade);
  logWait(event.symbol, price, `${reason} non exécuté : ${usdt.toFixed(2)} ${config.quote} demandés, ${state.portfolio.cash.toFixed(2)} en caisse, minimum ${MIN_NOTIONAL}`, "refus-event");
}

function closeExpired(): void {
  for (const pos of Object.values(state.portfolio.positions)) {
    if (!pos.exitAt || Date.parse(pos.exitAt) > Date.now()) continue;
    const price = executionPrice(pos.symbol);
    if (price === null) {
      logWait(pos.symbol, pos.entryPrice, "sortie d'événement reportée : flux de prix périmé", "flux");
      continue;
    }
    const trade = close(state.portfolio, { symbol: pos.symbol, book: "event", price, fee: config.fee, slippageBps: config.slippageBps, reason: "événement : sortie programmée" });
    if (trade) announce(trade);
  }
}

// Décision 100 % code sur les bougies clôturées ; Jev n'intervient que via le biais et le veto news
// Une seule décision par actif et par bougie : une news qui arrive ou s'estompe entre deux clôtures ne déclenche aucun ordre
export function decideAll(): void {
  let journaled = false;
  for (const symbol of config.symbols) {
    const closes = state.closes[symbol];
    if (!closes || state.unavailable[symbol]) continue;
    const candle = state.lastCandle[symbol];
    const settled = candle !== undefined && state.decided[symbol] === candle;
    if (settled && state.signals[symbol]) continue;
    const decision = decide({ symbol, closes, judgments: state.judgments, position: state.portfolio.positions[symbol] });
    // La tendance est calculée pour tous les actifs, mais le bot n'agit que sur ceux de la simulation
    state.signals[symbol] = decision;
    if (settled || (state.active.includes(symbol) && !act(decision))) continue;
    if (candle !== undefined) state.decided[symbol] = candle;
    if (!state.active.includes(symbol) || decision.action !== "HOLD") continue;
    state.waits = appendWait(state.waits, state.portfolio.trades, { time: new Date().toISOString(), symbol, price: state.prices[symbol] ?? decision.price, reason: decision.reason });
    journaled = true;
  }
  if (journaled) emit("journal", page("journal"));
}

async function refreshCandles(): Promise<void> {
  const { interval, window } = config.strategy;
  const results = await Promise.allSettled(
    config.symbols.map(async (symbol) => {
      const candles = await fetchCandles(symbol, interval, window);
      // La dernière bougie renvoyée est encore en cours : on ne décide que sur des clôtures
      state.closes[symbol] = candles.slice(0, -1).map((c) => c.close);
      state.prices[symbol] ??= candles.at(-1)!.close;
      const closedAt = candles.at(-2)!.time;
      delete state.unavailable[symbol];
      state.lastCandle[symbol] = closedAt;
    }),
  );
  // Un symbole en panne est signalé à l'interface et mis de côté : il ne gèle pas les décisions des autres
  results.forEach((result, i) => {
    if (result.status !== "rejected") return;
    const symbol = config.symbols[i]!;
    state.unavailable[symbol] = (result.reason as Error)?.message ?? String(result.reason);
    alert("error", `${symbol} indisponible : les cours ne se chargent plus (${state.unavailable[symbol]})`);
  });
  decideAll();
}

// Une seule entrée par publication, les plus récentes d'abord, sur la fenêtre glissante utilisée aussi par le backtest
export const latest = (judgments: Judgment[], now = Date.now()): Judgment[] =>
  [...new Map(judgments.map((j) => [headlineKey(j.headline), j])).values()]
    .filter((j) => Date.parse(j.headline.publishedAt) >= now - config.news.windowMs)
    .sort((a, b) => b.headline.publishedAt.localeCompare(a.headline.publishedAt))
    .slice(0, config.news.maxKept);

const byDateDesc = (a: { publishedAt: string }, b: { publishedAt: string }) => b.publishedAt.localeCompare(a.publishedAt);

// Jev ne juge que les titres jamais vus : chaque nouveauté met à jour le biais news et ouvre un événement suivi
async function pollSource(source: Source): Promise<void> {
  const known = new Set(state.seen);
  const all = await source.fetch().catch((err: Error) => {
    alert("warn", `Source d'actualités « ${source.name} » injoignable : ${err.message}`);
    return [];
  });
  const fresh = all.filter((h) => !known.has(headlineKey(h))).sort(byDateDesc);
  if (!fresh.length) return;
  // Premier passage sur cette source : le flux entier est neuf, on ne juge que les titres récents et on classe le reste
  const firstPass = !all.some((h) => known.has(headlineKey(h)));
  const todo = firstPass ? fresh.slice(0, FIRST_PASS_JUDGED) : fresh;
  const skipped = firstPass ? fresh.slice(FIRST_PASS_JUDGED) : [];
  if (skipped.length) state.seen = [...state.seen, ...skipped.map(headlineKey)].slice(-MAX_SEEN);

  // Texte complet récupéré pour les seuls titres à juger ; en cas d'échec, Jev juge le titre
  if (source.fetchBody) for (const h of todo) h.body = await source.fetchBody(h).catch(() => undefined);
  const judged = await judgeHeadlines(todo).catch((err: Error) => {
    alert("error", `Lecture des actualités impossible : Jev n'a pas pu juger ${todo.length} titre(s) de « ${source.name} » (${err.message})`);
    return [];
  });
  if (!judged.length) return;
  // Seules les publications réellement jugées sont marquées : un titre perdu sera repris au prochain passage
  state.seen = [...state.seen, ...judged.map((j) => headlineKey(j.headline))].slice(-MAX_SEEN);
  state.judgments = latest([...state.judgments, ...judged]);

  const tracked = judged.map((j) => track(j, source.kind, state.prices, config.news.minConfidence, Date.now(), config.symbols, config.quote)).filter((e) => e !== null);
  state.events = [...state.events, ...tracked].slice(-MAX_EVENTS);
  tracked.forEach(react);
  console.log(`${source.name} : ${judged.length} nouveau(x) titre(s) jugé(s), ${tracked.length} suivi(s)${skipped.length ? `, ${skipped.length} anciens ignorés au démarrage` : ""}`);
  emit("news", page("news"));
  if (tracked.length) emit("events", eventsView());
  decideAll();
}

// Relevé des prix à échéance (+5 min, +15 min, +1 h, +4 h) : on lit la bougie 1 min clôturée, même après un redémarrage
async function fillReadings(): Promise<void> {
  // Les événements suivis sous d'anciens symboles (autre devise ou plateforme) ne sont plus relevés
  const due = dueReadings(state.events).filter(({ event }) => config.symbols.includes(event.symbol));
  for (const { event, horizon, at } of due) {
    const candle = await fetchCandleAt(event.symbol, "1m", Math.floor(at / 60_000) * 60_000).catch(() => null);
    if (candle) event.after[horizon] = candle.close;
  }
  if (due.length) emit("events", eventsView());
}

const safely = (task: () => Promise<unknown>) => task().catch((err: Error) => alert("error", `Incident interne : ${err?.message ?? String(err)}`));

// Contrôles d'ouverture en --real : marchés négociables, soldes cohérents avec le portefeuille papier
// Bitvavo n'expose pas les droits d'une clé API : la consigne « clé sans droit de retrait » reste documentaire
async function checkExchange(): Promise<void> {
  if (!config.exchange) return;
  for (const symbol of config.symbols) {
    const filters = await symbolFilters(symbol);
    if (filters.status !== "trading") throw new Error(`exchange : ${symbol} n'est pas négociable (statut ${filters.status})`);
  }
  await reconcile(true);
  setInterval(() => safely(() => reconcile(false)), 3_600_000);
}

// Ce que le bot croit détenir doit exister sur le compte : refus de démarrer, ou drapeau de désynchronisation en cours de route
async function reconcile(atStart: boolean): Promise<void> {
  if (!config.exchange) return;
  const problem = (message: string) => {
    if (atStart) throw new Error(`exchange : ${message}`);
    desync(message);
  };
  const balances = await accountBalances();
  const held = Object.values(state.portfolio.positions).filter((pos) => pos.exchangeQty);
  for (const pos of held) {
    const base = baseOf(pos.symbol, config.quote);
    const free = balances[base] ?? 0;
    if (free + 1e-12 < pos.exchangeQty!) problem(`${pos.exchangeQty} ${base} attendus d'après le portefeuille papier, ${free} disponibles sur le compte`);
  }
  const missing = held.length ? null : cashProblem(state.portfolio, balances[config.quote] ?? 0, config.startCash);
  if (missing) problem(missing);
}

// Écart toléré entre les frais et glissements simulés et ceux réellement payés
const CASH_TOLERANCE = 0.02;

// Solde attendu sans position ouverte : ce qui reste au bot après ses gains et pertes, jamais plus que le capital déclaré
export function cashProblem(portfolio: Portfolio, cash: number, startCash: number): string | null {
  const traded = portfolio.totals.closed > 0;
  const expected = Math.min(startCash, traded ? portfolio.cash * (1 - CASH_TOLERANCE) : startCash);
  if (cash >= expected) return null;
  return `${cash.toFixed(2)} ${config.quote} disponibles sur le compte, ${(traded ? portfolio.cash : startCash).toFixed(2)} attendus par le bot`;
}

// Un état enregistré dans une autre devise (ancien BTCUSDT en dollars) ne peut pas être repris tel quel
export function staleState(saved: { active?: string[]; quote?: string }, quote: string, symbols: string[]): boolean {
  if (saved.quote && saved.quote !== quote) return true;
  return (saved.active ?? []).some((s) => !symbols.includes(s));
}

type Saved = Partial<typeof state> & { quote?: string };

// Met de côté un fichier qu'on ne peut pas reprendre, sans jamais l'effacer
async function archive(file: string): Promise<string> {
  const backup = file.replace(/\.json$/, `.${new Date().toISOString().replace(/[:.]/g, "-")}.bak.json`);
  await rename(file, backup);
  return backup;
}

// Reprend l'état enregistré ; en réel, refuse de démarrer plutôt que d'oublier des positions détenues sur le compte
export async function restoreState(file: string, real: boolean): Promise<void> {
  let saved: Saved | undefined;
  let damage = "";
  try {
    saved = (await readJson(file)) as Saved | undefined;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    damage = err.message;
  }
  if (saved === undefined && !damage) return;

  const positions = Object.entries(saved?.portfolio?.positions ?? {});
  if (saved && staleState(saved, config.quote, config.symbols)) {
    if (real && positions.some(([, pos]) => pos.exchangeQty)) throw new Error(`${file} contient des positions détenues sur Bitvavo, en ${saved.quote ?? "devise inconnue"} sur ${(saved.active ?? []).join(", ")} : remets la configuration QUOTE et BASES d'origine, ou vends-les avant d'en changer`);
    const backup = await archive(file);
    alert("info", `Simulation précédente archivée dans ${backup} : elle était libellée en ${saved.quote ?? "USDT"} avec des symboles ${(saved.active ?? []).join(", ") || "inconnus"}. Le bot repart d'un portefeuille neuf en ${config.quote}.`);
    return;
  }

  const active = (saved?.active ?? []).filter((s) => config.symbols.includes(s));
  if (!damage && (!saved?.portfolio || !active.length || positions.some(([, pos]) => pos.cost === undefined))) damage = "contenu incomplet";
  if (damage) {
    if (real) throw new Error(`${file} illisible (${damage}) : le bot ne sait plus ce qu'il détient sur Bitvavo. Restaure une sauvegarde, ou vérifie le compte puis déplace ce fichier pour repartir de zéro`);
    const backup = await archive(file);
    alert("error", `État enregistré illisible (${damage}), archivé dans ${backup}. Le bot repart d'un portefeuille neuf.`);
    return;
  }

  Object.assign(state, { ...saved, active, seen: saved!.seen ?? [], waits: saved!.waits ?? [], judgments: saved!.judgments ?? [] });
  // Positions sauvegardées avant l'ajout du champ `symbol` : la clé était le symbole
  for (const [key, pos] of Object.entries(state.portfolio.positions)) pos.symbol ??= key;
  // Portefeuilles sauvegardés avant les cumuls séparés : on les reconstruit à partir du journal restant
  state.portfolio.totals ??= totalsFrom(state.portfolio.trades);
  state.judgments = latest(state.judgments);
  // Journal enregistré avant les séries d'attente : une entrée par clôture de bougie, regroupée ici
  state.waits = state.waits.reduce<Wait[]>((acc, w) => (w.count ? [...acc, w] : appendWait(acc, state.portfolio.trades.filter((t) => t.time <= w.time), w)), []);
}

// Le test en direct ne porte aucun argent : abîmé, il est archivé et le bot continue
async function restoreEvents(): Promise<void> {
  try {
    state.events = ((await readJson(EVENTS_FILE)) as TrackedEvent[] | undefined) ?? [];
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    alert("error", `Test en direct illisible, archivé dans ${await archive(EVENTS_FILE)}`);
  }
}

export async function start(): Promise<void> {
  await restoreState(STATE_FILE, Boolean(config.exchange));
  await restoreEvents();
  restored = true;

  await checkExchange();

  startPriceFeed(
    config.symbols,
    (symbol, price) => {
      state.prices[symbol] = price;
      state.feedAt = Date.now();
    },
    (up, detail) => alert(up ? "info" : "warn", detail),
  );
  setInterval(() => emit("tick", live()), 1000);
  setInterval(trackEquity, 60_000);
  setInterval(() => safely(persist), 15_000);
  setInterval(() => safely(refreshCandles), config.candlesEverySec * 1000);
  setInterval(() => safely(fillReadings), 60_000);
  setInterval(closeExpired, 10_000);

  await safely(refreshCandles);
  // Chaque source a sa cadence : la presse toutes les 60 s, les sources primaires toutes les 30 s
  for (const source of SOURCES) {
    await safely(() => pollSource(source));
    setInterval(() => safely(() => pollSource(source)), source.everySec * 1000);
  }
  await safely(fillReadings);
}

// Prix d'entrée du témoin : le premier achat réel du bot s'il existe (même instant, même prix), sinon le prix courant avec glissement
function ensureHold(): void {
  if (state.portfolio.hold) return;
  const fills = Object.fromEntries(
    state.active.map((symbol) => {
      const first = state.portfolio.trades.find((trade) => trade.side === "BUY" && trade.symbol === symbol);
      return [symbol, first?.price ?? (state.prices[symbol] ?? 0) * (1 + config.slippageBps / 10_000)];
    }),
  );
  startHold(state.portfolio, fills, config.fee);
}

function trackEquity(): void {
  ensureHold();
  recordEquity(state.portfolio, state.prices);
}

// Nouvelle simulation : l'utilisateur choisit les actifs, le bot s'aligne aussitôt sur leur tendance
export async function reset(symbols: string[]): Promise<void> {
  const active = config.symbols.filter((s) => symbols.includes(s));
  if (!active.length) throw new Error("Choisis au moins un actif.");
  // Repartir de zéro en papier alors que l'exchange détient encore des positions désynchroniserait les deux
  if (Object.values(state.portfolio.positions).some((pos) => pos.exchangeQty)) throw new Error("Des positions sont ouvertes sur l'exchange : attends leur vente ou vends-les sur Bitvavo avant de recommencer.");
  state.active = active;
  state.portfolio = newPortfolio(config.startCash);
  state.waits = [];
  state.decided = {};
  decideAll();
  trackEquity();
  await persist();
  emit("reset", null);
}

// Backtest sur l'historique réel, mis en cache une heure ; même fonction `decide` que le live
const variant = (result: BacktestResult) => ({ curve: result.strategy, trades: result.trades, stats: result.stats });
type Comparison = Awaited<ReturnType<typeof compare>>;
const cache = new Map<string, { at: number; result: Comparison }>();

// Deux passes sur les mêmes bougies : sans news, puis avec les titres d'époque jugés par Jev (npm run history)
async function compare(symbols: string[]) {
  const entries = await Promise.all(symbols.map(async (s) => [s, await fetchHistory(s, config.strategy.interval, config.backtestYears)] as const));
  const history = Object.fromEntries(entries);
  const { judgments } = await loadArchive();
  const plain = backtest(history);
  const jev = judgments.length ? backtest(history, config, judgments) : null;
  const first = new Date(plain.times[0]!).toISOString();
  const covered = new Set(judgments.filter((j) => j.headline.publishedAt >= first).map((j) => j.headline.publishedAt.slice(0, 10)));
  return {
    symbols,
    times: plain.times,
    hold: plain.hold,
    holdStats: plain.stats.hold,
    plain: variant(plain),
    jev: jev && variant(jev),
    news: { headlines: judgments.length, daysCovered: covered.size, days: Math.round((plain.times.at(-1)! - plain.times[0]!) / 86_400_000) + 1 },
  };
}

export async function runBacktest(): Promise<Comparison> {
  const symbols = [...state.active];
  const hit = cache.get(symbols.join());
  if (hit && Date.now() - hit.at < 3_600_000) return hit.result;
  const result = await compare(symbols);
  cache.set(symbols.join(), { at: Date.now(), result });
  return result;
}

// Le texte complet ne sert qu'à Jev : l'interface n'affiche que le titre
const light = (j: Judgment): Judgment => ({ ...j, headline: { ...j.headline, body: undefined } });

// Listes paginées de l'interface, filtrées sur ce qui compte ; `scanned` = taille avant filtre
const LISTS = {
  journal: () => journal(state.portfolio.trades, state.waits),
  news: () => state.judgments.filter((j) => isImpactful(j, config.news.minConfidence, config.news.regulatoryRisk)).map(light),
  events: () => state.events.filter((e) => isStrong(e.judgment)).reverse().map((e) => ({ ...e, judgment: light(e.judgment) })),
};
const SCANNED: Record<ListName, () => number> = { journal: () => state.portfolio.trades.length + state.waits.length, news: () => state.judgments.length, events: () => state.events.length };
export type ListName = keyof typeof LISTS;
export const isList = (name: string): name is ListName => Object.hasOwn(LISTS, name);

export function page(name: ListName, offset = 0, limit = PAGE) {
  const all = LISTS[name]();
  return { items: all.slice(offset, offset + limit), total: all.length, scanned: SCANNED[name]() };
}

// Les `limit` points d'equity qui précèdent `before` : chargés quand on dézoome le graphique
export function historyBefore(before: string, limit = HISTORY_PAGE) {
  const older = state.portfolio.history.filter((h) => h.time < before);
  return older.slice(-limit);
}

function eventsView() {
  return { ...page("events"), since: state.events[0]?.seenAt ?? null, scoreboard: scoreboard(state.events), sources: SOURCES.map((s) => ({ name: s.name, kind: s.kind, everySec: s.everySec })) };
}

// Instantané léger poussé chaque seconde
function live() {
  const portfolio = state.portfolio;
  const total = equity(portfolio, state.prices);
  return {
    time: Date.now(),
    feedOk: Date.now() - state.feedAt < 5000,
    prices: state.prices,
    signals: state.signals,
    unavailable: state.unavailable,
    desynced: state.desynced,
    equity: total,
    hold: holdValue(portfolio, state.prices) ?? null,
    pnl: total - portfolio.startCash,
    cash: portfolio.cash,
    positions: Object.entries(portfolio.positions).map(([key, pos]) => {
      const price = state.prices[pos.symbol] ?? pos.entryPrice;
      return { ...pos, event: key !== pos.symbol, price, value: pos.qty * price, gain: price / pos.entryPrice - 1 };
    }),
    stats: stats(portfolio),
  };
}

// État de départ, chargé une fois à l'ouverture de la page puis après un reset ; les listes n'y ont que leur première page
export function view() {
  const portfolio = state.portfolio;
  return {
    config: {
      symbols: config.symbols,
      quote: config.quote,
      fee: config.fee,
      slippageBps: config.slippageBps,
      mode: config.exchange ? "real" : "paper",
      strategy: config.strategy,
      news: config.news,
      eventRules: config.eventRules,
      backtestYears: config.backtestYears,
    },
    active: state.active,
    alerts: state.alerts,
    startedAt: portfolio.startedAt,
    startCash: portfolio.startCash,
    // Seul le dernier jour d'equity part à l'ouverture : le reste est demandé en dézoomant
    history: portfolio.history.slice(-HISTORY_PAGE),
    // Juste de quoi poser les flèches d'achat et de vente sur les graphiques
    trades: portfolio.trades.map(({ time, symbol, side }) => ({ time, symbol, side })),
    journal: page("journal"),
    news: page("news"),
    events: eventsView(),
    live: live(),
  };
}
