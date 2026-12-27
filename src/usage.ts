import { PROVIDER_ID, getBaseUrl, normalizeKimiBaseV1 } from "./constants.ts";
import { getKimiProviderHeaders } from "./device.ts";
import { readStoredOAuthCredential, refreshKimiAuthToken } from "./oauth.ts";

const RESET_TIME_KEYS = [
  "resetTime",
  "reset_time",
  "resetAt",
  "reset_at",
  "resetsAt",
  "resets_at",
  "nextResetTime",
  "next_reset_time",
] as const;

export interface UsageRow {
  label: string;
  used: number;
  limit: number;
  resetTime?: string;
}

export interface UsageFormatOptions {
  now?: Date;
  timeZone?: string;
}

export interface KimiUsageQuotaItem {
  label: string;
  ratio?: number;
  percent?: number;
  usedOnly?: number;
  resetText?: string;
  detail?: string;
}

export interface KimiExtraUsageData {
  monthlyUsedText: string;
  monthlyLimitText: string;
  balanceText: string;
  hasMonthlyLimit: boolean;
  ratio?: number;
  percent?: number;
}

export interface KimiUsageData {
  quotas: KimiUsageQuotaItem[];
  extraUsage?: KimiExtraUsageData;
}

export interface KimiUsageSnapshot {
  summary: string;
  data?: KimiUsageData;
  error?: string;
}

export interface KimiUserInfoSnapshot {
  summary: string;
  info?: KimiUserInfo;
  error?: string;
}

interface BoosterWalletInfo {
  balanceCents: bigint;
  monthlyChargeLimitEnabled: boolean;
  monthlyChargeLimitCents: bigint;
  monthlyUsedCents: bigint;
  currency: string;
}

const FIXED_POINT_CENTS = 1_000_000n;

export function getKimiUsageToken(): string | null {
  const credential = readStoredOAuthCredential(PROVIDER_ID);
  if (credential?.access) return credential.access;
  const apiKey = process.env.KIMI_API_KEY?.trim();
  return apiKey || null;
}

function toNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toOptionalNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function getResetTime(record: Record<string, unknown>): string | undefined {
  for (const key of RESET_TIME_KEYS) {
    const value = toStringValue(record[key]);
    if (value) return value;
  }
  return undefined;
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

function fixedPointToCents(value: bigint): bigint {
  if (value > 0n && value < FIXED_POINT_CENTS) return 1n;
  return (value + FIXED_POINT_CENTS / 2n) / FIXED_POINT_CENTS;
}

function parseMoney(value: unknown): { cents: bigint; currency: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const cents = toBigInt(record.priceInCents);
  if (cents === null) return null;
  return {
    cents,
    currency: typeof record.currency === "string" ? record.currency : "",
  };
}

function parseBoosterWallet(value: unknown): BoosterWalletInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const balance = record.balance;
  if (typeof balance !== "object" || balance === null || Array.isArray(balance)) return null;
  const balanceRecord = balance as Record<string, unknown>;
  if (balanceRecord.type !== "BOOSTER") return null;
  const amount = toBigInt(balanceRecord.amount);
  if (amount === null || amount <= 0n) return null;

  const amountLeft = toBigInt(balanceRecord.amountLeft);
  const monthlyLimit = parseMoney(record.monthlyChargeLimit);
  const monthlyUsed = parseMoney(record.monthlyUsed);
  return {
    balanceCents: amountLeft === null ? 0n : fixedPointToCents(amountLeft),
    monthlyChargeLimitEnabled: record.monthlyChargeLimitEnabled === true,
    monthlyChargeLimitCents: monthlyLimit?.cents ?? 0n,
    monthlyUsedCents: monthlyUsed?.cents ?? 0n,
    currency: monthlyLimit?.currency || monthlyUsed?.currency || "USD",
  };
}

function formatCurrency(cents: bigint, currency: string): string {
  const symbol =
    currency.toUpperCase() === "USD" ? "$" : currency.toUpperCase() === "CNY" ? "¥" : "";
  const sign = cents < 0n ? "-" : "";
  const absolute = cents < 0n ? -cents : cents;
  const amount = `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
  return symbol ? `${symbol}${amount}` : `${amount} ${currency}`.trim();
}

function formatExtraUsage(info: BoosterWalletInfo): string[] {
  const hasMonthlyLimit = info.monthlyChargeLimitEnabled && info.monthlyChargeLimitCents > 0n;
  const lines = ["Extra Usage"];
  if (hasMonthlyLimit) {
    const used =
      info.monthlyUsedCents < info.monthlyChargeLimitCents
        ? info.monthlyUsedCents
        : info.monthlyChargeLimitCents;
    const percent = Number(
      (used * 100n + info.monthlyChargeLimitCents / 2n) / info.monthlyChargeLimitCents,
    );
    const barUnits = Number((used * 400n) / info.monthlyChargeLimitCents);
    lines.push(`${quotaBar(barUnits, 400)} ${percent}% used`);
  }
  lines.push(`Used this month: ${formatCurrency(info.monthlyUsedCents, info.currency)}`);
  lines.push(
    `Monthly limit: ${hasMonthlyLimit ? formatCurrency(info.monthlyChargeLimitCents, info.currency) : "Unlimited"}`,
  );
  lines.push(`Balance: ${formatCurrency(info.balanceCents, info.currency)}`);
  return lines;
}

// Quota model (upstream kimi-code #3787): the platform /usages payload now
// serves per-window used ratios under `usages` instead of absolute used/limit
// rows. Keys are snake_case (`limit_5h`, `limit_7d`, `limit_month_total`,
// `limit_month_code`); each entry carries `used_ratio` (0..1, sometimes a
// decimal string) and an optional `reset_time`. Rows are presence-driven —
// the backend omits windows the plan does not have. The legacy `usage` /
// `limits` rows are still served alongside during the transition, but the
// legacy wire is gone from kap-server, so quota rows win when present.
interface QuotaEntry {
  usedRatio: number;
  resetTime?: string;
}

const QUOTA_WINDOWS = [
  ["limit_5h", "5h limit"],
  ["limit_7d", "Weekly limit"],
  ["limit_month_total", "Monthly limit"],
] as const;

const QUOTA_MONTH_CODE_KEY = "limit_month_code";

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampRatio(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function toRatio(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? clampRatio(value) : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? clampRatio(parsed) : undefined;
}

function parseQuotaEntry(value: unknown): QuotaEntry | undefined {
  if (!isRecordValue(value)) return undefined;
  const usedRatio = toRatio(value.used_ratio);
  if (usedRatio === undefined) return undefined;
  const resetTime = toStringValue(value.reset_time);
  return {
    usedRatio,
    ...(resetTime ? { resetTime } : {}),
  };
}

function parseQuotaWindows(record: Record<string, unknown>): Map<string, QuotaEntry> {
  const windows = new Map<string, QuotaEntry>();
  const usages = record.usages;
  if (!isRecordValue(usages)) return windows;
  for (const key of [...QUOTA_WINDOWS.map(([key]) => key), QUOTA_MONTH_CODE_KEY]) {
    const entry = parseQuotaEntry(usages[key]);
    if (entry) windows.set(key, entry);
  }
  return windows;
}

function formatQuotaRow(label: string, entry: QuotaEntry, options: UsageFormatOptions): string {
  const percent = Math.min(100, Math.max(0, Math.round(clampRatio(entry.usedRatio) * 100)));
  const lines = [label, `${quotaBar(entry.usedRatio * 100, 100)} ${percent}% used`];
  const reset = formatResetLine(entry.resetTime, options);
  if (reset) lines.push(reset);
  return lines.join("\n");
}

// The kimi/code split of the monthly quota on the new plan: `code` is the
// code-typed share of the monthly total as served, `kimi` the remainder
// (mirrors upstream monthlyBreakdown in usage-format.ts / planUsage.ts).
function formatMonthlyBreakdown(total: QuotaEntry, windows: Map<string, QuotaEntry>): string {
  const codeRatio = clampRatio(windows.get(QUOTA_MONTH_CODE_KEY)?.usedRatio ?? 0);
  const kimiRatio = clampRatio(Math.round((total.usedRatio - codeRatio) * 1e6) / 1e6);
  const kimiPercent = Math.round(kimiRatio * 100);
  const codePercent = Math.round(codeRatio * 100);
  return `kimi ${kimiPercent}% · code ${codePercent}%`;
}

export function parseUsageRow(value: unknown, fallbackLabel: string): UsageRow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const limit = toNumber(record.limit);
  const usedValue = toNumber(record.used);
  const remaining = toNumber(record.remaining);
  const used = usedValue ?? (limit !== null && remaining !== null ? limit - remaining : null);
  if (limit === null && used === null) return null;
  return {
    label: String(record.name || record.title || fallbackLabel),
    used: used ?? 0,
    limit: limit ?? 0,
    ...(getResetTime(record) ? { resetTime: getResetTime(record) } : {}),
  };
}

function buildExtraUsageData(info: BoosterWalletInfo): KimiExtraUsageData {
  const hasMonthlyLimit = info.monthlyChargeLimitEnabled && info.monthlyChargeLimitCents > 0n;
  let ratio: number | undefined;
  let percent: number | undefined;
  if (hasMonthlyLimit) {
    const used =
      info.monthlyUsedCents < info.monthlyChargeLimitCents
        ? info.monthlyUsedCents
        : info.monthlyChargeLimitCents;
    percent = Number(
      (used * 100n + info.monthlyChargeLimitCents / 2n) / info.monthlyChargeLimitCents,
    );
    ratio = Number((used * 1000n) / info.monthlyChargeLimitCents) / 1000;
  }
  return {
    monthlyUsedText: formatCurrency(info.monthlyUsedCents, info.currency),
    monthlyLimitText: hasMonthlyLimit
      ? formatCurrency(info.monthlyChargeLimitCents, info.currency)
      : "Unlimited",
    balanceText: formatCurrency(info.balanceCents, info.currency),
    hasMonthlyLimit,
    ...(ratio !== undefined ? { ratio } : {}),
    ...(percent !== undefined ? { percent } : {}),
  };
}

export function parseUsageData(
  payload: unknown,
  options: UsageFormatOptions = {},
): KimiUsageData | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const quotas: KimiUsageQuotaItem[] = [];

  const quotaWindows = parseQuotaWindows(record);
  const hasQuotaRows = QUOTA_WINDOWS.some(([key]) => quotaWindows.has(key));
  if (hasQuotaRows) {
    for (const [key, label] of QUOTA_WINDOWS) {
      const entry = quotaWindows.get(key);
      if (!entry) continue;
      const ratio = clampRatio(entry.usedRatio);
      const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
      const resetText = formatResetLine(entry.resetTime, options) ?? undefined;
      const detail =
        key === "limit_month_total" ? formatMonthlyBreakdown(entry, quotaWindows) : undefined;
      quotas.push({
        label,
        ratio,
        percent,
        ...(resetText ? { resetText } : {}),
        ...(detail ? { detail } : {}),
      });
    }
  }

  const summary = hasQuotaRows ? null : parseUsageRow(record.usage, "Current week");
  if (summary) {
    quotas.push(toQuotaItem({ ...summary, label: normalizeUsageLabel(summary.label) }, options));
  }

  if (!hasQuotaRows && Array.isArray(record.limits)) {
    for (const [index, item] of record.limits.entries()) {
      const itemRecord =
        typeof item === "object" && item !== null && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : undefined;
      const detail = itemRecord ? (itemRecord.detail ?? itemRecord) : item;
      const fallbackLabel = itemRecord
        ? formatWindowLabel(
            itemRecord.window,
            index === 0 ? "Current 5h window" : `Limit #${index + 1}`,
          )
        : index === 0
          ? "Current 5h window"
          : `Limit #${index + 1}`;
      const row = parseUsageRow(detail, fallbackLabel);
      if (row) quotas.push(toQuotaItem(row, options));
    }
  }

  const extra = parseBoosterWallet(record.boosterWallet);
  return {
    quotas,
    ...(extra ? { extraUsage: buildExtraUsageData(extra) } : {}),
  };
}

function toQuotaItem(row: UsageRow, options: UsageFormatOptions): KimiUsageQuotaItem {
  if (row.limit <= 0) {
    return { label: row.label, usedOnly: row.used };
  }
  const used = Math.max(0, Math.min(row.used, row.limit));
  const ratio = used / row.limit;
  const percent = Math.round(ratio * 100);
  const resetText = formatResetLine(row.resetTime, options) ?? undefined;
  return {
    label: row.label,
    ratio,
    percent,
    ...(resetText ? { resetText } : {}),
  };
}

export function parseUsageSummary(payload: unknown, options: UsageFormatOptions = {}): string {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return "Usage: unavailable";
  }

  const record = payload as Record<string, unknown>;
  const lines: string[] = [];

  const quotaWindows = parseQuotaWindows(record);
  // A code-split entry without a monthly total renders no row of its own; it
  // only feeds the breakdown line, so it must not suppress the legacy rows.
  const hasQuotaRows = QUOTA_WINDOWS.some(([key]) => quotaWindows.has(key));
  if (hasQuotaRows) {
    for (const [key, label] of QUOTA_WINDOWS) {
      const entry = quotaWindows.get(key);
      if (!entry) continue;
      if (lines.length > 0) lines.push("");
      lines.push(...formatQuotaRow(label, entry, options).split("\n"));
      if (key === "limit_month_total") lines.push(formatMonthlyBreakdown(entry, quotaWindows));
    }
  }

  const summary = hasQuotaRows ? null : parseUsageRow(record.usage, "Current week");
  if (summary)
    lines.push(formatUsageRow({ ...summary, label: normalizeUsageLabel(summary.label) }, options));

  if (!hasQuotaRows && Array.isArray(record.limits)) {
    for (const [index, item] of record.limits.entries()) {
      const itemRecord =
        typeof item === "object" && item !== null && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : undefined;
      const detail = itemRecord ? (itemRecord.detail ?? itemRecord) : item;
      const fallbackLabel = itemRecord
        ? formatWindowLabel(
            itemRecord.window,
            index === 0 ? "Current 5h window" : `Limit #${index + 1}`,
          )
        : index === 0
          ? "Current 5h window"
          : `Limit #${index + 1}`;
      const row = parseUsageRow(detail, fallbackLabel);
      if (row) {
        if (lines.length > 0) lines.push("");
        lines.push(formatUsageRow(row, options));
      }
    }
  }

  const extraUsage = parseBoosterWallet(record.boosterWallet);
  if (extraUsage) {
    if (lines.length > 0) lines.push("");
    lines.push(...formatExtraUsage(extraUsage));
  }

  while (lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? "Usage: no usage data" : lines.join("\n");
}

function normalizeUsageLabel(label: string): string {
  return /weekly|week/i.test(label) ? "Current week" : label;
}

function formatWindowLabel(value: unknown, fallbackLabel: string): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fallbackLabel;
  const record = value as Record<string, unknown>;
  const duration = toNumber(record.duration);
  const unit = String(record.timeUnit ?? record.time_unit ?? "").toUpperCase();
  if (!duration || !unit) return fallbackLabel;

  const minutes = unit.includes("HOUR")
    ? duration * 60
    : unit.includes("MINUTE")
      ? duration
      : undefined;
  if (unit.includes("WEEK")) return `Current ${duration}w window`;
  if (unit.includes("DAY")) return `Current ${duration}d window`;
  if (!minutes) return fallbackLabel;
  if (minutes % 60 === 0) return `Current ${minutes / 60}h window`;
  return `Current ${minutes}m window`;
}

export function formatUsageRow(row: UsageRow, options: UsageFormatOptions = {}): string {
  if (row.limit <= 0) return `${row.label}\n${row.used} used`;
  const used = Math.max(0, Math.min(row.used, row.limit));
  const percent = Math.round((used / row.limit) * 100);
  const lines = [row.label, `${quotaBar(used, row.limit)} ${percent}% used`];
  const reset = formatResetLine(row.resetTime, options);
  if (reset) lines.push(reset);
  return lines.join("\n");
}

function formatResetLine(value: unknown, options: UsageFormatOptions = {}): string | null {
  const text = toStringValue(value);
  if (!text) return null;
  const date = parseDate(text);
  if (!date) return null;
  const now = options.now ?? new Date();
  if (date.getTime() <= now.getTime()) return "Reset";
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  return `Resets ${formatResetDate(date, now, timeZone)}`;
}

export function formatResetTime(value: unknown, options: UsageFormatOptions = {}): string | null {
  const text = toStringValue(value);
  if (!text) return null;
  const date = parseDate(text);
  if (!date) return null;

  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  return formatResetDate(date, now, timeZone);
}

function formatResetDate(date: Date, now: Date, timeZone: string): string {
  const sameDay = datePart(date, timeZone) === datePart(now, timeZone);
  const time = formatTime(date, timeZone);
  const prefix = sameDay ? "" : `${formatMonthDay(date, timeZone)} at `;
  return `${prefix}${time} (${timeZone})`;
}

function parseDate(value: string): Date | null {
  const timestamp = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  const date = Number.isFinite(timestamp)
    ? new Date(timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function datePart(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).format(date);
}

function formatMonthDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone,
  }).format(date);
}

function formatTime(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hour12: true,
    minute: "2-digit",
    timeZone,
  }).formatToParts(date);
  const hour = parts.find((part) => part.type === "hour")?.value ?? "";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "";
  const dayPeriod = parts.find((part) => part.type === "dayPeriod")?.value.toLowerCase() ?? "";
  return `${hour}:${minute}${dayPeriod}`;
}

function quotaBar(used: number, limit: number): string {
  const width = 50;
  const ratio = Math.max(0, Math.min(1, used / limit));
  const filled = Math.floor(ratio * width);
  const partial = partialBlock(ratio * width - filled);
  const empty = width - filled - (partial ? 1 : 0);
  return `${"█".repeat(filled)}${partial}${" ".repeat(Math.max(0, empty))}`;
}

function partialBlock(value: number): string {
  if (value < 0.125) return "";
  if (value < 0.25) return "▏";
  if (value < 0.375) return "▎";
  if (value < 0.5) return "▍";
  if (value < 0.625) return "▌";
  if (value < 0.75) return "▋";
  if (value < 0.875) return "▊";
  return "▉";
}

export function buildKimiUsageUrl(baseUrl = getBaseUrl("openai")): string {
  return `${normalizeKimiBaseV1(baseUrl)}/usages`;
}

function fetchKimiUsage(token: string, signal: AbortSignal): Promise<Response> {
  return fetch(buildKimiUsageUrl(), {
    method: "GET",
    headers: {
      ...getKimiProviderHeaders(),
      Authorization: `Bearer ${token}`,
    },
    signal,
  });
}

interface KimiSnapshotOptions {
  timeoutMs?: number;
  token?: string;
  refreshOnUnauthorized?: boolean;
}

interface KimiSnapshotEndpoint<TSnapshot extends { summary: string; error?: string }> {
  prefix: string;
  request: (token: string, signal: AbortSignal) => Promise<Response>;
  fromPayload: (payload: unknown) => TSnapshot;
  fromError: (summary: string, error: string) => TSnapshot;
}

async function fetchKimiSnapshot<TSnapshot extends { summary: string; error?: string }>(
  endpoint: KimiSnapshotEndpoint<TSnapshot>,
  options: KimiSnapshotOptions = {},
): Promise<TSnapshot> {
  const token = options.token ?? getKimiUsageToken();
  if (!token) {
    const error = "missing credentials. Run /login kimi-coding.";
    return endpoint.fromError(`${endpoint.prefix}: ${error}`, error);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    let response = await endpoint.request(token, controller.signal);
    if (response.status === 401 && options.refreshOnUnauthorized !== false) {
      const refreshed = await refreshKimiAuthToken(token, { signal: controller.signal });
      if (refreshed) response = await endpoint.request(refreshed, controller.signal);
    }
    if (!response.ok) {
      const error = `fetch failed (${response.status})`;
      return endpoint.fromError(`${endpoint.prefix}: ${error}`, error);
    }
    const payload = (await response.json()) as unknown;
    return endpoint.fromPayload(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = `fetch failed (${message})`;
    return endpoint.fromError(`${endpoint.prefix}: ${detail}`, detail);
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchKimiUsageSnapshot(
  options: KimiSnapshotOptions = {},
): Promise<KimiUsageSnapshot> {
  return fetchKimiSnapshot<KimiUsageSnapshot>(
    {
      prefix: "Usage",
      request: fetchKimiUsage,
      fromPayload: (payload) => {
        const summary = parseUsageSummary(payload);
        const data = parseUsageData(payload);
        return data ? { summary, data } : { summary, error: "unavailable" };
      },
      fromError: (summary, error) => ({ summary, error }),
    },
    options,
  );
}

export async function fetchKimiUsageSummary(): Promise<string> {
  return (await fetchKimiUsageSnapshot()).summary;
}

export interface KimiUserInfo {
  userId: string;
  nickname: string;
  userLevel: number;
  userLevelName: string;
  email?: string;
  /**
   * Plan generation from the managed /me profile (upstream #3921). Distinguishes
   * v1 plans from v2 plans (e.g. Go, Plus, Pro, Max, Ultra), where the monthly
   * kimi/code quota split is served.
   */
  goodsVersion?: number;
}

export function parseKimiUserInfo(payload: unknown): KimiUserInfo | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const userId = toStringValue(record.user_id);
  if (!userId) return null;
  const email = toStringValue(record.email);
  const goodsVersion = toOptionalNumber(record.goods_version);
  return {
    userId,
    nickname: toStringValue(record.nickname) ?? "",
    userLevel: toNumber(record.user_level) ?? 0,
    userLevelName: toStringValue(record.user_level_name)?.trim() ?? "",
    ...(email ? { email } : {}),
    ...(goodsVersion !== null ? { goodsVersion } : {}),
  };
}

export function formatKimiUserInfo(info: KimiUserInfo): string {
  const parts = [info.nickname || info.userId];
  const hasGoodsVersion =
    info.goodsVersion !== undefined && Number.isInteger(info.goodsVersion) && info.goodsVersion > 0;
  const planVersion = hasGoodsVersion ? `v${info.goodsVersion}` : null;
  if (info.userLevelName) {
    const details: string[] = [];
    if (info.userLevel > 0) details.push(`Lv ${info.userLevel}`);
    if (planVersion) details.push(planVersion);
    parts.push(
      details.length > 0 ? `${info.userLevelName} (${details.join(", ")})` : info.userLevelName,
    );
  } else if (planVersion) {
    parts.push(`plan ${planVersion}`);
  }
  if (info.email) parts.push(info.email);
  return parts.join(" · ");
}

export function buildKimiUserInfoUrl(baseUrl = getBaseUrl("openai")): string {
  return `${normalizeKimiBaseV1(baseUrl)}/me`;
}

function fetchKimiUserInfo(token: string, signal: AbortSignal): Promise<Response> {
  return fetch(buildKimiUserInfoUrl(), {
    method: "GET",
    headers: {
      ...getKimiProviderHeaders(),
      Authorization: `Bearer ${token}`,
    },
    signal,
  });
}

export async function fetchKimiUserInfoSnapshot(
  options: KimiSnapshotOptions = {},
): Promise<KimiUserInfoSnapshot> {
  return fetchKimiSnapshot<KimiUserInfoSnapshot>(
    {
      prefix: "Account",
      request: fetchKimiUserInfo,
      fromPayload: (payload) => {
        const info = parseKimiUserInfo(payload);
        if (!info) return { summary: "Account: malformed response", error: "malformed response" };
        return { summary: formatKimiUserInfo(info), info };
      },
      fromError: (summary, error) => ({ summary, error }),
    },
    options,
  );
}
