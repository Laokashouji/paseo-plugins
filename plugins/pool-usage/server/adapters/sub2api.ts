import { createHash } from "node:crypto";
import type {
  PoolAccountReading,
  PoolBalanceReading,
  PoolNote,
  PoolWindowReading,
  SourceStatus,
} from "../../shared/contracts";
import { clampPct, maskIdentity } from "../../shared/aggregate";
import type { StoredSub2Api } from "../store";

const REQUEST_TIMEOUT_MS = 12_000;
// 超过 1 亿美元的钱包余额视为服务端配置的「不限额」虚拟余额，避免在卡片上展示 10 位占位数字
const UNLIMITED_BALANCE_THRESHOLD = 100_000_000;

interface Sub2ApiSubscriptionSummaryItem {
  id?: number;
  group_id?: number;
  group_name?: string;
  status?: string;
  daily_used_usd?: number | null;
  daily_limit_usd?: number | null;
  weekly_used_usd?: number | null;
  weekly_limit_usd?: number | null;
  monthly_used_usd?: number | null;
  monthly_limit_usd?: number | null;
  expires_at?: string | null;
}

interface Sub2ApiDashboardPlatformStat {
  platform?: string;
  total_requests?: number;
  total_tokens?: number;
  total_actual_cost?: number;
  today_requests?: number;
  today_tokens?: number;
  today_actual_cost?: number;
}

interface Sub2ApiDashboardStats {
  total_requests?: number;
  total_actual_cost?: number;
  today_requests?: number;
  today_actual_cost?: number;
  by_platform?: Sub2ApiDashboardPlatformStat[];
}

interface Sub2ApiKeyUsageResponse {
  isValid?: boolean;
  planName?: string;
  mode?: string;
  balance?: number;
  remaining?: number;
  subscription?: {
    daily_limit_usd?: number | null;
    daily_usage_usd?: number | null;
    weekly_limit_usd?: number | null;
    weekly_usage_usd?: number | null;
    monthly_limit_usd?: number | null;
    monthly_usage_usd?: number | null;
    expires_at?: string | null;
  } | null;
  usage?: {
    today?: { actual_cost?: number; requests?: number };
    total?: { actual_cost?: number; requests?: number };
  } | null;
}

interface Sub2ApiAdminAccount {
  id: number;
  name?: string;
  platform?: string;
  type?: string;
  status?: string;
  schedulable?: boolean;
  error_message?: string;
  extra?: Record<string, unknown> | null;
}

interface Sub2ApiAdminAccountsPage {
  items?: Sub2ApiAdminAccount[];
  pages?: number;
  total?: number;
}

interface Sub2ApiEnvelope<T> {
  code?: number;
  message?: string;
  data?: T;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

function safeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "请求超时（12 秒）";
    return error.message;
  }
  return "Sub2API 请求失败";
}

async function sub2ApiJson<T>(
  baseUrl: string,
  endpoint: string,
  token: string | null,
  body: unknown | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  const response = await fetchFn(`${baseUrl}${endpoint}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const parsed = (await response.json()) as Sub2ApiEnvelope<T> | T;
  if (parsed && typeof parsed === "object" && "data" in parsed) {
    return (parsed as Sub2ApiEnvelope<T>).data as T;
  }
  return parsed as T;
}

const tokenCache = new Map<string, { token: string; at: number }>();
const TOKEN_TTL_MS = 15 * 60_000;

async function resolveAccessToken(
  site: { id: string; url: string; email: string; token: string; password: string },
  fetchFn: typeof fetch,
): Promise<string> {
  if (site.token.trim()) return site.token.trim();
  const baseUrl = normalizeBaseUrl(site.url);
  const cacheKey = `${site.id}:${baseUrl}:${site.email}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached.token;
  if (!site.email.trim() || !site.password) {
    throw new Error("请填写 Bearer Token，或填写登录邮箱与密码。");
  }
  const login = await sub2ApiJson<{ access_token?: string }>(
    baseUrl,
    "/api/v1/auth/login",
    null,
    { email: site.email.trim(), password: site.password },
    fetchFn,
  );
  if (!login?.access_token) throw new Error("Sub2API 登录未返回 access_token");
  tokenCache.set(cacheKey, { token: login.access_token, at: Date.now() });
  return login.access_token;
}

function windowFromUsd(
  id: string,
  label: string,
  shortLabel: string,
  tier: PoolWindowReading["tier"],
  used: number | null | undefined,
  limit: number | null | undefined,
  resetsAt: string | null,
): PoolWindowReading | null {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return null;
  const safeUsed = typeof used === "number" && Number.isFinite(used) ? Math.max(0, used) : 0;
  const usedPct = clampPct((safeUsed / limit) * 100);
  return {
    id,
    label,
    shortLabel,
    poolGroup: null,
    tier,
    usedPct,
    remainingPct: clampPct(100 - usedPct),
    resetsAt,
  };
}

function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  if (safe >= 1000) return `$${Math.round(safe).toLocaleString("en-US")}`;
  return `$${safe.toFixed(2)}`;
}

function formatPlatformLabel(platform: string | undefined): string {
  const p = (platform ?? "").trim().toLowerCase();
  if (p === "openai") return "OpenAI";
  if (p === "anthropic") return "Anthropic";
  if (p === "gemini") return "Gemini";
  return platform?.trim() || "其他";
}

function formatDateYmd(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asIsoString(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseAdminCodexAccount(
  site: StoredSub2Api,
  baseUrl: string,
  acc: Sub2ApiAdminAccount,
  checkedAt: string,
): PoolAccountReading | null {
  const extra = acc.extra && typeof acc.extra === "object" ? acc.extra : {};
  const windows: PoolWindowReading[] = [];

  const w5Min = asFiniteNumber(extra.codex_5h_window_minutes) ?? 0;
  const w5Used = asFiniteNumber(extra.codex_5h_used_percent);
  if (w5Min > 0 && w5Used !== null) {
    const usedPct = clampPct(w5Used);
    windows.push({
      id: "five_hour",
      label: "5 小时",
      shortLabel: "5h",
      poolGroup: null,
      tier: "session",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: asIsoString(extra.codex_5h_reset_at),
    });
  }

  const w7Min = asFiniteNumber(extra.codex_7d_window_minutes) ?? 0;
  const w7Used = asFiniteNumber(extra.codex_7d_used_percent);
  if (w7Min > 0 && w7Used !== null) {
    const usedPct = clampPct(w7Used);
    windows.push({
      id: "weekly",
      label: "7 天",
      shortLabel: "7d",
      poolGroup: null,
      tier: "weekly",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: asIsoString(extra.codex_7d_reset_at),
    });
  }

  // 若 5h/7d 命名字段缺失但 primary/secondary 存在，按窗口分钟数兜底归类
  if (windows.length === 0) {
    for (const prefix of ["codex_primary", "codex_secondary"] as const) {
      const mins = asFiniteNumber(extra[`${prefix}_window_minutes`]) ?? 0;
      const used = asFiniteNumber(extra[`${prefix}_used_percent`]);
      if (mins <= 0 || used === null) continue;
      const isWeekly = mins >= 60 * 24 * 3;
      const id = isWeekly ? "weekly" : "five_hour";
      if (windows.some((w) => w.id === id)) continue;
      const usedPct = clampPct(used);
      const resetAfter = asFiniteNumber(extra[`${prefix}_reset_after_seconds`]);
      const updatedMs = Date.parse(String(extra.codex_usage_updated_at ?? ""));
      const resetsAt =
        resetAfter !== null && resetAfter > 0 && Number.isFinite(updatedMs)
          ? new Date(updatedMs + resetAfter * 1000).toISOString()
          : null;
      windows.push({
        id,
        label: isWeekly ? "7 天" : "5 小时",
        shortLabel: isWeekly ? "7d" : "5h",
        poolGroup: null,
        tier: isWeekly ? "weekly" : "session",
        usedPct,
        remainingPct: clampPct(100 - usedPct),
        resetsAt,
      });
    }
  }

  let resetCredits: PoolAccountReading["resetCredits"] = null;
  const creditSnap = extra.codex_reset_credit_snapshot as
    | { available_count?: unknown; credits?: Array<{ id?: unknown; expires_at?: unknown }> }
    | undefined;
  if (creditSnap && typeof creditSnap === "object") {
    const count = asFiniteNumber(creditSnap.available_count) ?? 0;
    if (count > 0) {
      const list = Array.isArray(creditSnap.credits) ? creditSnap.credits : [];
      const sorted = [...list].sort((a, b) => {
        const am = Date.parse(String(a?.expires_at ?? ""));
        const bm = Date.parse(String(b?.expires_at ?? ""));
        return (Number.isFinite(am) ? am : Number.POSITIVE_INFINITY) -
          (Number.isFinite(bm) ? bm : Number.POSITIVE_INFINITY);
      });
      resetCredits = {
        availableCount: Math.trunc(count),
        nextCreditId: typeof sorted[0]?.id === "string" ? sorted[0].id : null,
        nextExpiresAt: asIsoString(sorted[0]?.expires_at),
      };
    }
  }

  const rawEmail = typeof extra.email === "string" ? extra.email.trim() : "";
  const rawName = (acc.name ?? "").trim();
  const displayName = rawName || (rawEmail ? maskIdentity(rawEmail) : `账号 #${acc.id}`);
  const fingerprint = rawEmail
    ? sha256(rawEmail.toLowerCase())
    : sha256(`${baseUrl}:admin-account:${acc.id}`);

  const errParts: string[] = [];
  if (acc.error_message?.trim()) errParts.push(acc.error_message.trim());
  if (acc.status && acc.status !== "active") errParts.push(`状态：${acc.status}`);
  if (acc.schedulable === false) errParts.push("已暂停调度");
  const error = errParts.length > 0 ? errParts.join(" · ") : null;

  if (windows.length === 0 && !error) return null;

  return {
    key: `s2a_adm_${sha256(`${site.id}:codex:${acc.id}`).slice(0, 22)}`,
    fingerprint,
    sourceKind: "sub2api",
    sourceId: site.id,
    sourceName: site.name,
    sourceAccountId: String(acc.id),
    providerId: "codex",
    providerLabel: "Codex 号池",
    displayName,
    planLabel: acc.schedulable === false ? "暂停调度" : "OAuth 号池",
    checkedAt: asIsoString(extra.codex_usage_updated_at) ?? checkedAt,
    lastServedAt: null,
    stale: false,
    error,
    windows,
    balances: [],
    resetCredits,
    canRedeemResetCredit: false,
  };
}

function parseAdminClaudeOAuthAccount(
  site: StoredSub2Api,
  baseUrl: string,
  acc: Sub2ApiAdminAccount,
  checkedAt: string,
): PoolAccountReading | null {
  const extra = acc.extra && typeof acc.extra === "object" ? acc.extra : {};
  const windows: PoolWindowReading[] = [];

  const fiveUsed =
    asFiniteNumber(extra.claude_5h_used_percent) ??
    asFiniteNumber(extra.five_hour_used_percent) ??
    asFiniteNumber((extra.five_hour as { utilization?: unknown } | undefined)?.utilization);
  if (fiveUsed !== null) {
    const usedPct = clampPct(fiveUsed);
    windows.push({
      id: "five_hour",
      label: "5 小时",
      shortLabel: "5h",
      poolGroup: null,
      tier: "session",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt:
        asIsoString(extra.claude_5h_reset_at) ??
        asIsoString((extra.five_hour as { resets_at?: unknown } | undefined)?.resets_at),
    });
  }

  const weekUsed =
    asFiniteNumber(extra.claude_7d_used_percent) ??
    asFiniteNumber(extra.seven_day_used_percent) ??
    asFiniteNumber((extra.seven_day as { utilization?: unknown } | undefined)?.utilization);
  if (weekUsed !== null) {
    const usedPct = clampPct(weekUsed);
    windows.push({
      id: "weekly",
      label: "7 天",
      shortLabel: "7d",
      poolGroup: null,
      tier: "weekly",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt:
        asIsoString(extra.claude_7d_reset_at) ??
        asIsoString((extra.seven_day as { resets_at?: unknown } | undefined)?.resets_at),
    });
  }

  const rawEmail = typeof extra.email === "string" ? extra.email.trim() : "";
  const rawName = (acc.name ?? "").trim();
  const displayName = rawName || (rawEmail ? maskIdentity(rawEmail) : `账号 #${acc.id}`);
  const fingerprint = rawEmail
    ? sha256(rawEmail.toLowerCase())
    : sha256(`${baseUrl}:admin-account:${acc.id}`);

  const errParts: string[] = [];
  if (acc.error_message?.trim()) errParts.push(acc.error_message.trim());
  if (acc.status && acc.status !== "active") errParts.push(`状态：${acc.status}`);
  if (acc.schedulable === false) errParts.push("已暂停调度");
  const error = errParts.length > 0 ? errParts.join(" · ") : null;

  if (windows.length === 0 && !error) return null;

  return {
    key: `s2a_adm_${sha256(`${site.id}:claude:${acc.id}`).slice(0, 22)}`,
    fingerprint,
    sourceKind: "sub2api",
    sourceId: site.id,
    sourceName: site.name,
    sourceAccountId: String(acc.id),
    providerId: "claude",
    providerLabel: "Claude 号池",
    displayName,
    planLabel: acc.schedulable === false ? "暂停调度" : "OAuth 号池",
    checkedAt,
    lastServedAt: null,
    stale: false,
    error,
    windows,
    balances: [],
    resetCredits: null,
    canRedeemResetCredit: false,
  };
}

async function readSub2ApiAdminPool(
  site: StoredSub2Api,
  baseUrl: string,
  token: string,
  checkedAt: string,
  fetchFn: typeof fetch,
): Promise<{ status: SourceStatus; accounts: PoolAccountReading[] } | null> {
  const allItems: Sub2ApiAdminAccount[] = [];
  let page = 1;
  let pages = 1;
  while (page <= pages && page <= 20) {
    const res = await sub2ApiJson<Sub2ApiAdminAccountsPage | Sub2ApiAdminAccount[]>(
      baseUrl,
      `/api/v1/admin/accounts?page=${page}&page_size=100`,
      token,
      undefined,
      fetchFn,
    );
    if (Array.isArray(res)) {
      allItems.push(...res);
      break;
    }
    if (Array.isArray(res?.items)) {
      allItems.push(...res.items);
    }
    pages = typeof res?.pages === "number" && res.pages > 0 ? res.pages : 1;
    page++;
  }

  const accounts: PoolAccountReading[] = [];
  for (const item of allItems) {
    if (item.platform === "openai" && item.type === "oauth") {
      const parsed = parseAdminCodexAccount(site, baseUrl, item, checkedAt);
      if (parsed) accounts.push(parsed);
    } else if (item.platform === "anthropic" && item.type === "oauth") {
      const parsed = parseAdminClaudeOAuthAccount(site, baseUrl, item, checkedAt);
      if (parsed) accounts.push(parsed);
    }
  }

  if (accounts.length === 0) return null;

  return {
    status: {
      id: site.id,
      kind: "sub2api",
      name: site.name,
      enabled: true,
      status: "ok",
      accountCount: accounts.length,
      message: `管理员号池：已读取 ${accounts.length} 个 OAuth 账号缓存配额`,
      checkedAt,
    },
    accounts,
  };
}

async function readSub2ApiByApiKey(
  site: StoredSub2Api,
  baseUrl: string,
  apiKey: string,
  checkedAt: string,
  fetchFn: typeof fetch,
): Promise<{ status: SourceStatus; accounts: PoolAccountReading[] }> {
  const res = await sub2ApiJson<Sub2ApiKeyUsageResponse>(baseUrl, "/v1/usage", apiKey, undefined, fetchFn);
  const planName = (res.planName ?? "").trim() || site.name;
  const windows: PoolWindowReading[] = [];
  const balances: PoolBalanceReading[] = [];
  const notes: PoolNote[] = [];

  if (res.subscription) {
    const sub = res.subscription;
    const daily = windowFromUsd("daily", "每日限额", "日", "daily", sub.daily_usage_usd, sub.daily_limit_usd, null);
    const weekly = windowFromUsd("weekly", "7 天限额", "7d", "weekly", sub.weekly_usage_usd, sub.weekly_limit_usd, null);
    const monthly = windowFromUsd(
      "monthly",
      "每月限额",
      "月",
      "monthly",
      sub.monthly_usage_usd,
      sub.monthly_limit_usd,
      sub.expires_at ?? null,
    );
    if (daily) windows.push(daily);
    if (weekly) windows.push(weekly);
    if (monthly) windows.push(monthly);

    const exp = formatDateYmd(sub.expires_at);
    if (exp) {
      notes.push({ id: "sub-expires", label: "订阅有效至", value: `${planName} · ${exp}`, tone: "default" });
    }
  }

  const rawBalance = typeof res.balance === "number" && Number.isFinite(res.balance) ? res.balance : null;
  const isUnlimited =
    (rawBalance !== null && rawBalance >= UNLIMITED_BALANCE_THRESHOLD) ||
    res.mode === "unrestricted" ||
    res.remaining === -1;

  if (rawBalance !== null && !isUnlimited) {
    balances.push({
      id: "balance",
      label: "账户余额",
      used: null,
      remaining: rawBalance,
      limit: null,
      unit: "usd",
      resetsAt: null,
    });
  }

  const todayCost = res.usage?.today?.actual_cost;
  const todayReq = res.usage?.today?.requests;
  const totalCost = res.usage?.total?.actual_cost;

  if (windows.length === 0) {
    if (typeof todayCost === "number" && Number.isFinite(todayCost)) {
      balances.push({
        id: "today_cost",
        label: "今日消费",
        used: todayCost,
        remaining: null,
        limit: null,
        unit: "usd",
        resetsAt: null,
      });
    }
    if (typeof totalCost === "number" && Number.isFinite(totalCost)) {
      balances.push({
        id: "total_cost",
        label: "累计消费",
        used: totalCost,
        remaining: null,
        limit: null,
        unit: "usd",
        resetsAt: null,
      });
    }
  } else if (typeof todayCost === "number" && Number.isFinite(todayCost)) {
    notes.push({
      id: "today-spend",
      label: "今日消费",
      value: typeof todayReq === "number" ? `${formatUsd(todayCost)}（${todayReq} 次）` : formatUsd(todayCost),
      tone: "default",
    });
  }

  if (isUnlimited) {
    notes.push({ id: "quota-mode", label: "额度模式", value: "不限额", tone: "ok" });
  }

  const account: PoolAccountReading = {
    key: `s2a_${sha256(`${site.id}:apikey:${planName}`).slice(0, 24)}`,
    fingerprint: sha256(`${baseUrl}:apikey:${planName.toLowerCase()}`),
    sourceKind: "sub2api",
    sourceId: site.id,
    sourceName: site.name,
    sourceAccountId: "apikey",
    providerId: `sub2api_${sha256(`${site.id}:${planName}`).slice(0, 12)}`,
    providerLabel: `Sub2API · ${planName}`,
    displayName: site.email ? maskIdentity(site.email) : site.name,
    planLabel: isUnlimited ? "不限额" : planName,
    checkedAt,
    lastServedAt: null,
    stale: false,
    error: null,
    windows,
    balances,
    notes,
    resetCredits: null,
    canRedeemResetCredit: false,
  };

  return {
    status: {
      id: site.id,
      kind: "sub2api",
      name: site.name,
      enabled: true,
      status: "ok",
      accountCount: 1,
      message: `已通过 API Key 读取 ${planName}`,
      checkedAt,
    },
    accounts: [account],
  };
}

export async function readSub2ApiQuotas(
  site: StoredSub2Api,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ status: SourceStatus; accounts: PoolAccountReading[] }> {
  const checkedAt = new Date().toISOString();
  if (!site.enabled) {
    return {
      status: {
        id: site.id,
        kind: "sub2api",
        name: site.name,
        enabled: false,
        status: "disabled",
        accountCount: 0,
        message: "已停用",
        checkedAt,
      },
      accounts: [],
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = normalizeBaseUrl(site.url);

  try {
    // 若用户填写了 sk-... 格式的 API Key，直接调用 /v1/usage 无需登录态 JWT
    if (/^sk-/i.test(site.token.trim())) {
      return await readSub2ApiByApiKey(site, baseUrl, site.token.trim(), checkedAt, fetchFn);
    }

    const token = await resolveAccessToken(site, fetchFn);
    const meRes = await sub2ApiJson<{ email?: string; username?: string; role?: string; balance?: number }>(
      baseUrl,
      "/api/v1/auth/me",
      token,
      undefined,
      fetchFn,
    ).catch(() => null);

    // 管理员角色：优先读取 /api/v1/admin/accounts 中服务端缓存的底层 OAuth 号池配额（不穿透上游，零风控）
    if (meRes?.role === "admin") {
      const adminResult = await readSub2ApiAdminPool(site, baseUrl, token, checkedAt, fetchFn).catch(
        () => null,
      );
      if (adminResult) return adminResult;
    }

    const [summaryRes, statsRes] = await Promise.all([
      sub2ApiJson<
        { subscriptions?: Sub2ApiSubscriptionSummaryItem[]; items?: Sub2ApiSubscriptionSummaryItem[] } | Sub2ApiSubscriptionSummaryItem[]
      >(baseUrl, "/api/v1/subscriptions/summary", token, undefined, fetchFn).catch(() => []),
      sub2ApiJson<Sub2ApiDashboardStats>(
        baseUrl,
        "/api/v1/usage/dashboard/stats",
        token,
        undefined,
        fetchFn,
      ).catch(() => null),
    ]);

    const items: Sub2ApiSubscriptionSummaryItem[] = Array.isArray(summaryRes)
      ? summaryRes
      : Array.isArray(summaryRes?.subscriptions)
        ? summaryRes.subscriptions
        : Array.isArray(summaryRes?.items)
          ? summaryRes.items
          : [];

    const userLabel = meRes?.email || site.email || meRes?.username || site.name;
    const displayName = userLabel.includes("@") ? maskIdentity(userLabel) : userLabel;
    const rawBalance = typeof meRes?.balance === "number" && Number.isFinite(meRes.balance) ? meRes.balance : null;
    const isUnlimitedBalance = rawBalance !== null && rawBalance >= UNLIMITED_BALANCE_THRESHOLD;
    const realBalance =
      rawBalance !== null && !isUnlimitedBalance
        ? ({
            id: "balance",
            label: "账户余额",
            used: null,
            remaining: rawBalance,
            limit: null,
            unit: "usd",
            resetsAt: null,
          } satisfies PoolBalanceReading)
        : null;

    const statsBalances: PoolBalanceReading[] = [];
    const statsNotes: PoolNote[] = [];
    if (statsRes) {
      if (typeof statsRes.today_actual_cost === "number" && Number.isFinite(statsRes.today_actual_cost)) {
        statsBalances.push({
          id: "today_cost",
          label: "今日消费",
          used: statsRes.today_actual_cost,
          remaining: null,
          limit: null,
          unit: "usd",
          resetsAt: null,
        });
      }
      if (typeof statsRes.total_actual_cost === "number" && Number.isFinite(statsRes.total_actual_cost)) {
        statsBalances.push({
          id: "total_cost",
          label: "累计消费",
          used: statsRes.total_actual_cost,
          remaining: null,
          limit: null,
          unit: "usd",
          resetsAt: null,
        });
      }
      for (const plat of statsRes.by_platform ?? []) {
        const today = typeof plat.today_actual_cost === "number" ? plat.today_actual_cost : 0;
        const total = typeof plat.total_actual_cost === "number" ? plat.total_actual_cost : 0;
        const todayReq = typeof plat.today_requests === "number" ? plat.today_requests : 0;
        if (today <= 0 && total <= 0) continue;
        const name = formatPlatformLabel(plat.platform);
        const value =
          today > 0
            ? `今日 ${formatUsd(today)}（${todayReq} 次）· 累计 ${formatUsd(total)}`
            : `今日 $0.00 · 累计 ${formatUsd(total)}`;
        statsNotes.push({
          id: `platform:${(plat.platform ?? name).toLowerCase()}`,
          label: name,
          value,
          tone: "default",
        });
      }
    }

    const accounts: PoolAccountReading[] = [];
    let hasAnyLimitWindow = false;

    for (const [idx, sub] of items.entries()) {
      const groupName = (sub.group_name ?? "").trim() || `订阅组 #${sub.group_id ?? idx + 1}`;
      const windows: PoolWindowReading[] = [];
      const daily = windowFromUsd("daily", "每日限额", "日", "daily", sub.daily_used_usd, sub.daily_limit_usd, null);
      const weekly = windowFromUsd("weekly", "7 天限额", "7d", "weekly", sub.weekly_used_usd, sub.weekly_limit_usd, null);
      const monthly = windowFromUsd(
        "monthly",
        "每月限额",
        "月",
        "monthly",
        sub.monthly_used_usd,
        sub.monthly_limit_usd,
        sub.expires_at ?? null,
      );
      if (daily) windows.push(daily);
      if (weekly) windows.push(weekly);
      if (monthly) windows.push(monthly);
      if (windows.length > 0) hasAnyLimitWindow = true;

      const balances: PoolBalanceReading[] = [];
      const notes: PoolNote[] = [];
      if (typeof sub.monthly_limit_usd === "number" && sub.monthly_limit_usd > 0) {
        const used = sub.monthly_used_usd ?? 0;
        balances.push({
          id: `monthly_${sub.group_id ?? idx}`,
          label: `${groupName} 月度额度`,
          used,
          remaining: Math.max(0, sub.monthly_limit_usd - used),
          limit: sub.monthly_limit_usd,
          unit: "usd",
          resetsAt: sub.expires_at ?? null,
        });
      } else {
        const exp = formatDateYmd(sub.expires_at);
        notes.push({
          id: `sub:${sub.group_id ?? idx}`,
          label: "订阅分组",
          value: exp ? `${groupName}（有效至 ${exp}）` : groupName,
          tone: "ok",
        });
      }
      if (idx === 0) {
        if (realBalance) balances.push(realBalance);
        if (windows.length === 0) {
          balances.push(...statsBalances);
        }
        notes.push(...statsNotes);
        if (isUnlimitedBalance) {
          notes.push({ id: "quota-mode", label: "账户额度", value: "不限额", tone: "ok" });
        }
      }

      const providerKey = `sub2api_${sha256(`${site.id}:${groupName}`).slice(0, 12)}`;
      accounts.push({
        key: `s2a_${sha256(`${site.id}:${sub.id ?? idx}:${groupName}`).slice(0, 24)}`,
        fingerprint: sha256(`${baseUrl}:${userLabel.toLowerCase()}:${groupName.toLowerCase()}`),
        sourceKind: "sub2api",
        sourceId: site.id,
        sourceName: site.name,
        sourceAccountId: String(sub.id ?? idx),
        providerId: providerKey,
        providerLabel: `Sub2API · ${groupName}`,
        displayName,
        planLabel:
          isUnlimitedBalance && windows.length === 0
            ? "不限额"
            : sub.status === "active"
              ? "生效中"
              : sub.status || null,
        checkedAt,
        lastServedAt: null,
        stale: false,
        error: null,
        windows,
        balances,
        notes,
        resetCredits: null,
        canRedeemResetCredit: false,
      });
    }

    if (accounts.length === 0 && (realBalance || statsBalances.length > 0 || isUnlimitedBalance)) {
      const balances: PoolBalanceReading[] = [];
      if (realBalance) balances.push(realBalance);
      balances.push(...statsBalances);
      const notes = [...statsNotes];
      if (isUnlimitedBalance) {
        notes.push({ id: "quota-mode", label: "账户额度", value: "不限额", tone: "ok" });
      }
      accounts.push({
        key: `s2a_${sha256(`${site.id}:balance:${userLabel}`).slice(0, 24)}`,
        fingerprint: sha256(`${baseUrl}:${userLabel.toLowerCase()}:balance`),
        sourceKind: "sub2api",
        sourceId: site.id,
        sourceName: site.name,
        sourceAccountId: "balance",
        providerId: "sub2api",
        providerLabel: `Sub2API · ${site.name}`,
        displayName,
        planLabel: isUnlimitedBalance ? "不限额" : "余额账户",
        checkedAt,
        lastServedAt: null,
        stale: false,
        error: null,
        windows: [],
        balances,
        notes,
        resetCredits: null,
        canRedeemResetCredit: false,
      });
    }

    return {
      status: {
        id: site.id,
        kind: "sub2api",
        name: site.name,
        enabled: true,
        status: "ok",
        accountCount: accounts.length,
        message: accounts.length
          ? hasAnyLimitWindow
            ? `已读取 ${accounts.length} 个订阅配额`
            : `已读取 ${accounts.length} 个订阅/消费统计`
          : "已连接（无活跃订阅）",
        checkedAt,
      },
      accounts,
    };
  } catch (error) {
    return {
      status: {
        id: site.id,
        kind: "sub2api",
        name: site.name,
        enabled: true,
        status: "error",
        accountCount: 0,
        message: `连接 Sub2API 失败（${safeError(error)}）`,
        checkedAt,
      },
      accounts: [],
    };
  }
}

export async function testSub2ApiSite(
  input: { url: string; email: string; token: string; password: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; accountCount: number; message: string }> {
  const result = await readSub2ApiQuotas(
    {
      id: "test",
      name: "测试站点",
      url: input.url,
      email: input.email,
      enabled: true,
      token: input.token,
      password: input.password,
    },
    options,
  );
  return {
    ok: result.status.status === "ok",
    accountCount: result.accounts.length,
    message: result.status.message || (result.status.status === "ok" ? "连接成功" : "连接失败"),
  };
}
