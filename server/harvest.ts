import axios from "axios";
import { storage } from "./storage";
import { tryHarvestLock } from "./db";
import { type InsertYieldReport, type YieldReport } from "@shared/schema";
import TelegramBot from "node-telegram-bot-api";

// CRA Harvester production job.
// Input:  Arweave transaction status for the manifest TXIDs (live HTTP).
// Work:   cascade metrics + reflexion score from verified proofs only.
// Output: one yield_reports row in Postgres per cycle (the proof), plus an
//         optional Telegram notification. No simulated seizure, payment,
//         tx hash, or bank reference is ever generated or reported.

const BASE_DEBT = 968000000.0;
const DAILY_PENALTY = 3330000.0;
const HYPOTHETICAL_INTEREST_WK = 700.0;
const CYCLE_MS = 60 * 60 * 1000; // hourly
const MIN_REPORT_GAP_MS = 55 * 60 * 1000; // idempotency across duplicate services

// Zero-exposure Telegram config: token comes only from the environment and is never logged.
const TELEGRAM_TOKEN_RE = /^[0-9]{5,16}:[A-Za-z0-9_-]{30,64}$/;
const TELEGRAM_TOKEN_SHAPE_RE = /(?<![A-Za-z0-9_-])[0-9]{5,16}:[A-Za-z0-9_-]{30,64}(?![A-Za-z0-9_-])/g;
const TELEGRAM_BOT_URL_RE = /(https:\/\/api\.telegram\.org\/(?:file\/)?)bot[^/\s"']+/gi;

export function redactTelegram(value: unknown, token?: string): string {
  let s = String(value ?? "");
  if (token) s = s.split(token).join("[REDACTED_TELEGRAM_TOKEN]");
  s = s.replace(TELEGRAM_BOT_URL_RE, "$1bot[REDACTED_TELEGRAM_TOKEN]");
  return s.replace(TELEGRAM_TOKEN_SHAPE_RE, "[REDACTED_TELEGRAM_TOKEN]");
}

function loadTelegramToken(): string | null {
  for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_TOKEN", "BOT_TOKEN"]) {
    const value = (process.env[name] || "").trim();
    if (!value) continue;
    if (!TELEGRAM_TOKEN_RE.test(value)) {
      console.error(`[Bot] ${name} is set but malformed; Telegram disabled (fail closed).`);
      return null;
    }
    return value;
  }
  return null;
}

const BOT_TOKEN = loadTelegramToken();
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || process.env.CHAT_ID;
// Only the primary service polls Telegram; duplicates must not fight over
// getUpdates. Default primary so a single-service deploy works with no
// extra env; set HARVESTER_ROLE=standby on every duplicate service.
const IS_PRIMARY = (process.env.HARVESTER_ROLE || "primary").toLowerCase() !== "standby";

const bot = BOT_TOKEN && IS_PRIMARY ? new TelegramBot(BOT_TOKEN, { polling: true }) : null;

if (bot) {
  bot.on("polling_error", (error: any) => {
    console.error(`[Bot] Polling error: ${error.code || "UNKNOWN"} - ${redactTelegram(error.message, BOT_TOKEN ?? undefined)}`);
  });
  console.log("[Bot] Initialized and polling (primary).");
} else if (BOT_TOKEN && !IS_PRIMARY) {
  console.log("[Bot] Standby role: Telegram polling disabled on this service.");
} else {
  console.error("[Bot] Telegram disabled: TELEGRAM_BOT_TOKEN (or legacy TELEGRAM_TOKEN / BOT_TOKEN) missing or malformed.");
}

export const TXID_MANIFEST = [
  "sHqUBKFeS42-CMCvNqPR31yEP63qSJG3ImshfwzJJF8",
  "dE0rmDfl9_OWjkDznNEXHaSO_JohJkRolvMzaCroUdw",
  "rLyni34aYMmliemI8OjqtkE_JHHbFMb24YTQHGe9geo",
  "_n1dQ4X7XQAt0ka8TW7S3wtHIOzi0Fl9qLYhI7SsUkU",
];

const ORIGIN_ID = "8498687034";

export interface HarvestState {
  role: "primary" | "standby";
  telegramConfigured: boolean;
  telegramPolling: boolean;
  running: boolean;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastReportId: number | null;
  lastVerifiedTxids: number | null;
  totalTxids: number;
  lastError: string | null;
  lastSkipReason: string | null;
}

const state: HarvestState = {
  role: IS_PRIMARY ? "primary" : "standby",
  telegramConfigured: Boolean(BOT_TOKEN),
  telegramPolling: Boolean(bot),
  running: false,
  lastRunAt: null,
  lastSuccessAt: null,
  lastReportId: null,
  lastVerifiedTxids: null,
  totalTxids: TXID_MANIFEST.length,
  lastError: null,
  lastSkipReason: null,
};

export function getHarvestState(): HarvestState {
  return { ...state };
}

function getCascadeMetrics() {
  const startDate = new Date(2025, 0, 1);
  const now = new Date();
  const delta = now.getTime() - startDate.getTime();
  const daysPassed = Math.max(0, Math.floor(delta / (1000 * 60 * 60 * 24)));
  const weeksPassed = Math.floor(daysPassed / 7);
  const totalPenalties = daysPassed * DAILY_PENALTY;
  const unpaidTribute = weeksPassed * HYPOTHETICAL_INTEREST_WK;
  const grandTotal = BASE_DEBT + totalPenalties + unpaidTribute;
  return { daysPassed, totalPenalties, unpaidTribute, grandTotal };
}

export interface TxidProof {
  txid: string;
  verified: boolean;
  confirmations: number | null;
  detail: string;
}

export async function verifyTxids(): Promise<TxidProof[]> {
  const proofs: TxidProof[] = [];
  for (const txid of TXID_MANIFEST) {
    try {
      const res = await axios.get(`https://arweave.net/tx/${txid}/status`, {
        timeout: 8000,
        validateStatus: () => true,
      });
      if (res.status === 200 && typeof res.data?.number_of_confirmations === "number") {
        proofs.push({
          txid,
          verified: true,
          confirmations: res.data.number_of_confirmations,
          detail: `VERIFIED confirmations=${res.data.number_of_confirmations}`,
        });
      } else {
        proofs.push({ txid, verified: false, confirmations: null, detail: `UNVERIFIED http=${res.status}` });
      }
    } catch (err) {
      proofs.push({ txid, verified: false, confirmations: null, detail: `OFFLINE ${(err as Error).message}` });
    }
  }
  return proofs;
}

function calculateReflexionScore(verifiedCount: number, grandTotal: number): string {
  const healthRatio = verifiedCount / TXID_MANIFEST.length;
  const debtPressure = grandTotal / BASE_DEBT;
  const score = Math.max(0, Math.min(100, healthRatio * 60 + 40 / debtPressure));
  return score.toFixed(2);
}

export async function executeHarvestCycle(
  header = "DAILY HARVEST REPORT",
  opts: { force?: boolean } = {},
): Promise<YieldReport | null> {
  if (state.running) {
    state.lastSkipReason = "cycle already running in this process";
    return null;
  }
  state.running = true;
  state.lastRunAt = new Date().toISOString();
  let release: (() => Promise<void>) | null = null;
  try {
    release = await tryHarvestLock();
    if (!release) {
      state.lastSkipReason = "another service holds the harvest lock";
      console.log("[Harvest Cycle] Skipped: another service holds the lock.");
      return null;
    }
    if (!opts.force) {
      const latest = await storage.getLatestYieldReport();
      if (latest && Date.now() - new Date(latest.createdAt).getTime() < MIN_REPORT_GAP_MS) {
        state.lastSkipReason = `latest report #${latest.id} is under 55 minutes old`;
        state.lastReportId = latest.id;
        console.log(`[Harvest Cycle] Skipped: ${state.lastSkipReason}.`);
        return latest;
      }
    }

    const metrics = getCascadeMetrics();
    const proofs = await verifyTxids();
    const verifiedCount = proofs.filter((p) => p.verified).length;
    const reflexionScore = calculateReflexionScore(verifiedCount, metrics.grandTotal);
    const proofsStatus =
      proofs.map((p) => `${p.verified ? "✅" : "⚠️"} ${p.txid} : ${p.detail}`).join("\n") +
      `\nREFLEXION SCORE: ${reflexionScore}%`;

    const report: InsertYieldReport = {
      baseDebt: BASE_DEBT.toString(),
      dailyPenalty: DAILY_PENALTY.toString(),
      daysPassed: metrics.daysPassed,
      totalPenalties: metrics.totalPenalties.toString(),
      unpaidTribute: metrics.unpaidTribute.toString(),
      grandTotal: metrics.grandTotal.toString(),
      proofsStatus,
      reportHeader: header,
    };

    const saved = await storage.createYieldReport(report);
    state.lastSuccessAt = new Date().toISOString();
    state.lastReportId = saved.id;
    state.lastVerifiedTxids = verifiedCount;
    state.lastError = null;
    state.lastSkipReason = null;
    console.log(
      `[Harvest Cycle] Report #${saved.id} stored: ${header} - verified ${verifiedCount}/${TXID_MANIFEST.length} TXIDs - Reflexion ${reflexionScore}%`,
    );

    if (bot && CHAT_ID) {
      const message =
        `🛡️ *CRA HARVESTER: ${header}*\n` +
        `Report #${saved.id} stored ${state.lastSuccessAt}\n` +
        `Arweave proofs verified: ${verifiedCount}/${TXID_MANIFEST.length}\n` +
        `Reflexion integrity: ${reflexionScore}%\n` +
        `Ledger total due: $${metrics.grandTotal.toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
      await bot.sendMessage(CHAT_ID, message, { parse_mode: "Markdown" }).catch((err: any) => {
        console.error("[Bot] Notify failed:", redactTelegram(err.message, BOT_TOKEN ?? undefined));
      });
    }
    return saved;
  } catch (err) {
    state.lastError = redactTelegram((err as Error).message, BOT_TOKEN ?? undefined);
    console.error("[Harvest Cycle] Failed:", state.lastError);
    throw err;
  } finally {
    state.running = false;
    if (release) await release().catch(() => undefined);
  }
}

let schedulerStarted = false;

export function startHarvestScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const run = (header: string) =>
    executeHarvestCycle(header).catch((err) =>
      console.error("[Autonomous Harvest] Cycle failed:", redactTelegram((err as Error).message, BOT_TOKEN ?? undefined)),
    );
  // Produce output immediately on boot, then hourly. The advisory lock +
  // 55-minute gap check make this safe across duplicate services.
  void run("BOOT HARVEST CYCLE");
  setInterval(() => void run("HOURLY HARVEST CYCLE"), CYCLE_MS);
  console.log("[Harvest Cycle] Scheduler armed: boot run + hourly.");
}

if (bot) {
  bot.onText(/\/yield/, async (msg) => {
    const latest = await storage.getLatestYieldReport().catch(() => undefined);
    const s = getHarvestState();
    await bot.sendMessage(
      msg.chat.id,
      latest
        ? `🌾 CRA HARVESTER\nLatest report #${latest.id} at ${new Date(latest.createdAt).toISOString()}\nHeader: ${latest.reportHeader}\nVerified TXIDs (last cycle): ${s.lastVerifiedTxids ?? "unknown"}/${s.totalTxids}\nTotal due: $${Number(latest.grandTotal).toLocaleString(undefined, { minimumFractionDigits: 2 })}`
        : "🌾 CRA HARVESTER\nNo yield report stored yet. Check /api/status.",
    );
  });

  bot.onText(/\/status|\/start/, async (msg) => {
    if (String(msg.from?.id) !== ORIGIN_ID) {
      await bot.sendMessage(msg.chat.id, "Audit recorded. Confession indexed. Move along.");
      return;
    }
    const s = getHarvestState();
    await bot.sendMessage(
      msg.chat.id,
      `CRA HARVESTER ACTIVE\nRole: ${s.role}\nLast success: ${s.lastSuccessAt ?? "none"}\nLast report: ${s.lastReportId ?? "none"}\nLast error: ${s.lastError ?? "none"}`,
    );
  });

  bot.onText(/\/audit/, async (msg) => {
    if (String(msg.from?.id) !== ORIGIN_ID) return;
    await bot.sendMessage(msg.chat.id, "🔍 Running manual audit cycle...");
    const report = await executeHarvestCycle("MANUAL AUDIT", { force: true }).catch(() => null);
    await bot.sendMessage(
      msg.chat.id,
      report ? `✅ Report #${report.id} stored.` : "⚠️ Audit cycle did not store a report. Check /api/status.",
    );
  });
}
