import { createHash } from "node:crypto";
import type {
  PoolAccountReading,
  PoolBalanceReading,
  PoolWindowReading,
  ResetCreditInfo,
  SourceStatus,
} from "../../shared/contracts";
import { clampPct, maskIdentity, normalizeProvider } from "../../shared/aggregate";
import type { StoredHub } from "../store";

const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_CONCURRENCY = 4;

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CODEX_CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const ANTIGRAVITY_SUMMARY_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
const GROK_USAGE_URL = "https://api.x.ai/v1/usage";

// Matches T3 Code UUIDv5 namespace so reset-credit retries remain idempotent across tools.
const CREDIT_REDEEM_NAMESPACE = Buffer.from([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

export function creditRedeemRequestId(accountId: string, creditId: string): string {
  const payload = Buffer.concat([CREDIT_REDEEM_NAMESPACE, Buffer.from(`${accountId}:${creditId}`, "utf8")]);
  const bytes = createHash("sha1").update(payload).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeHubEndpoint(hubUrl: string, subPath: string): string {
  const base = new URL(hubUrl.trim());
  base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
  return new URL(`v0/management/${subPath}`, base).toString();
}

function safeErrorCode(error: unknown): string {
  if (error instanceof HubHttpError) return error.message;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "请求超时（15 秒）";
    }
    const code =
      (error as { cause?: { code?: string }; code?: string }).cause?.code ||
      (error as { code?: string }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) {
      return `网络错误（${code}）`;
    }
  }
  return "管理接口请求失败";
}

class HubHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface CpaAuthFile {
  id: string;
  auth_index: string;
  provider: string;
  email?: string;
  disabled?: boolean;
  project_id?: string;
  id_token?: {
    chatgpt_account_id?: string;
    chatgpt_plan_type?: string;
    plan_type?: string;
  };
}

async function managementRequest(
  hub: { url: string; managementKey: string },
  subPath: string,
  body: unknown | undefined,
  fetchFn: typeof fetch,
): Promise<unknown> {
  const url = normalizeHubEndpoint(hub.url, subPath);
  const response = await fetchFn(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${hub.managementKey}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    if (response.status === 401) {
      throw new HubHttpError(401, "管理密钥校验失败（HTTP 401，已中止后续请求以防触发封禁）");
    }
    if (response.status === 403) {
      throw new HubHttpError(403, "Hub 拒绝访问（HTTP 403，可能已触发限流或封禁）");
    }
    throw new HubHttpError(response.status, `Hub 返回 HTTP ${response.status}`);
  }
  return response.json();
}

async function proxyApiCall(
  hub: { url: string; managementKey: string },
  account: CpaAuthFile,
  header: Record<string, string>,
  url: string,
  data: unknown | undefined,
  fetchFn: typeof fetch,
): Promise<string> {
  const raw = (await managementRequest(
    hub,
    "api-call",
    {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: JSON.stringify(data) }),
    },
    fetchFn,
  )) as { status_code?: number; body?: string };

  const statusCode = typeof raw?.status_code === "number" ? raw.status_code : 0;
  if (statusCode < 200 || statusCode >= 300) {
    throw new HubHttpError(statusCode, `上游供应商拒绝请求（HTTP ${statusCode}）`);
  }
  return typeof raw.body === "string" ? raw.body : "";
}

function codexPlanLabel(planType: string | undefined): string | null {
  if (!planType) return null;
  const lower = planType.toLowerCase();
  if (lower.includes("pro")) return "ChatGPT Pro";
  if (lower.includes("team")) return "ChatGPT Team";
  if (lower.includes("plus")) return "ChatGPT Plus";
  if (lower.includes("enterprise")) return "ChatGPT Enterprise";
  return planType;
}

function durationTier(seconds: number | undefined): {
  id: string;
  label: string;
  shortLabel: string;
  tier: PoolWindowReading["tier"];
} {
  if (seconds === 604800) return { id: "weekly", label: "7 天", shortLabel: "7d", tier: "weekly" };
  if (seconds === 18000) return { id: "five_hour", label: "5 小时", shortLabel: "5h", tier: "session" };
  if (seconds === 86400) return { id: "daily", label: "每日", shortLabel: "1d", tier: "daily" };
  if (seconds && seconds > 0) {
    if (seconds <= 36_000) {
      const h = Math.round(seconds / 3600);
      return { id: "five_hour", label: `${h} 小时`, shortLabel: `${h}h`, tier: "session" };
    }
    if (seconds >= 400_000) {
      const d = Math.round(seconds / 86400);
      return { id: "weekly", label: `${d} 天`, shortLabel: `${d}d`, tier: "weekly" };
    }
  }
  return { id: "window", label: "配额窗口", shortLabel: "窗口", tier: "other" };
}

function epochOrIsoToIso(value: number | string | null | undefined): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

async function probeCodexAccount(
  hub: StoredHub,
  account: CpaAuthFile,
  fetchFn: typeof fetch,
  checkedAt: string,
): Promise<PoolAccountReading> {
  const header: Record<string, string> = {
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  };

  const usageBody = await proxyApiCall(hub, account, header, `${CODEX_BASE}/usage`, undefined, fetchFn);
  const usage = JSON.parse(usageBody) as {
    plan_type?: string;
    rate_limit?: {
      primary_window?: { used_percent?: number; reset_at?: number | null; limit_window_seconds?: number } | null;
      secondary_window?: { used_percent?: number; reset_at?: number | null; limit_window_seconds?: number } | null;
    } | null;
  };

  const windows: PoolWindowReading[] = [];
  const pushWindow = (
    w: { used_percent?: number; reset_at?: number | null; limit_window_seconds?: number } | null | undefined,
    fallback: { id: string; label: string; shortLabel: string; tier: PoolWindowReading["tier"] },
  ) => {
    if (!w || typeof w.used_percent !== "number") return;
    const meta = w.limit_window_seconds ? durationTier(w.limit_window_seconds) : fallback;
    const usedPct = clampPct(w.used_percent);
    windows.push({
      id: meta.id,
      label: meta.label,
      shortLabel: meta.shortLabel,
      poolGroup: null,
      tier: meta.tier,
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: epochOrIsoToIso(w.reset_at),
    });
  };

  pushWindow(usage.rate_limit?.primary_window, {
    id: "five_hour",
    label: "5 小时",
    shortLabel: "5h",
    tier: "session",
  });
  pushWindow(usage.rate_limit?.secondary_window, {
    id: "weekly",
    label: "7 天",
    shortLabel: "7d",
    tier: "weekly",
  });

  let resetCredits: ResetCreditInfo | null = null;
  try {
    const creditBody = await proxyApiCall(hub, account, header, CODEX_CREDIT_URL, undefined, fetchFn);
    const parsed = JSON.parse(creditBody) as {
      credits?: Array<{ id?: string; status?: string; reset_type?: string; expires_at?: string }>;
    };
    const now = Date.now();
    const available = (parsed.credits ?? [])
      .filter(
        (c) =>
          c.id &&
          c.reset_type === "codex_rate_limits" &&
          c.status === "available" &&
          c.expires_at &&
          Date.parse(c.expires_at) > now,
      )
      .sort((a, b) => Date.parse(a.expires_at!) - Date.parse(b.expires_at!));
    if (available.length > 0) {
      resetCredits = {
        availableCount: available.length,
        nextCreditId: available[0].id!,
        nextExpiresAt: epochOrIsoToIso(available[0].expires_at),
      };
    }
  } catch {
    // Reset credit endpoint is optional.
  }

  const identity = account.email || account.id_token?.chatgpt_account_id || account.id;
  const planType =
    usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;

  return {
    key: `cpa_${sha256(`${hub.id}:codex:${account.id}`).slice(0, 24)}`,
    fingerprint: sha256(identity.toLowerCase()),
    sourceKind: "cliproxyapi",
    sourceId: hub.id,
    sourceName: hub.name,
    sourceAccountId: account.id,
    providerId: "codex",
    providerLabel: "Codex 号池",
    displayName: account.email ? maskIdentity(account.email) : maskIdentity(account.id),
    planLabel: codexPlanLabel(planType),
    checkedAt,
    lastServedAt: null,
    stale: false,
    error: null,
    windows,
    balances: [],
    resetCredits,
    canRedeemResetCredit: Boolean(resetCredits?.nextCreditId),
  };
}

async function probeClaudeAccount(
  hub: StoredHub,
  account: CpaAuthFile,
  fetchFn: typeof fetch,
  checkedAt: string,
): Promise<PoolAccountReading> {
  const header: Record<string, string> = {
    Authorization: "Bearer $TOKEN$",
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": "claude-code/2.1.273",
  };
  const body = await proxyApiCall(hub, account, header, CLAUDE_USAGE_URL, undefined, fetchFn);
  const usage = JSON.parse(body) as {
    five_hour?: { utilization?: number | null; resets_at?: string | null } | null;
    seven_day?: { utilization?: number | null; resets_at?: string | null } | null;
    extra_usage?: {
      is_enabled?: boolean;
      monthly_limit?: number | null;
      used_credits?: number | null;
    } | null;
    limits?: Array<{
      kind?: string;
      percent?: number | null;
      resets_at?: string | null;
      scope?: { model?: { display_name?: string } | null } | null;
    }>;
  };

  const windows: PoolWindowReading[] = [];
  if (typeof usage.five_hour?.utilization === "number") {
    const usedPct = clampPct(usage.five_hour.utilization);
    windows.push({
      id: "five_hour",
      label: "5 小时",
      shortLabel: "5h",
      poolGroup: null,
      tier: "session",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: epochOrIsoToIso(usage.five_hour.resets_at),
    });
  }
  if (typeof usage.seven_day?.utilization === "number") {
    const usedPct = clampPct(usage.seven_day.utilization);
    windows.push({
      id: "weekly",
      label: "7 天",
      shortLabel: "7d",
      poolGroup: null,
      tier: "weekly",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: epochOrIsoToIso(usage.seven_day.resets_at),
    });
  }
  for (const limit of usage.limits ?? []) {
    if (limit.kind === "weekly_scoped" && limit.scope?.model?.display_name && typeof limit.percent === "number") {
      const modelName = limit.scope.model.display_name.trim();
      const usedPct = clampPct(limit.percent);
      windows.push({
        id: `${modelName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}:weekly`,
        label: `${modelName} · 7 天`,
        shortLabel: `${modelName} 7d`,
        poolGroup: modelName,
        tier: "weekly",
        usedPct,
        remainingPct: clampPct(100 - usedPct),
        resetsAt: epochOrIsoToIso(limit.resets_at),
      });
    }
  }

  const balances: PoolBalanceReading[] = [];
  if (
    usage.extra_usage?.is_enabled &&
    typeof usage.extra_usage.used_credits === "number" &&
    typeof usage.extra_usage.monthly_limit === "number"
  ) {
    const usedUsd = usage.extra_usage.used_credits / 100;
    const limitUsd = usage.extra_usage.monthly_limit / 100;
    balances.push({
      id: "extra_usage",
      label: "超额用量",
      used: usedUsd,
      remaining: Math.max(0, limitUsd - usedUsd),
      limit: limitUsd,
      unit: "usd",
      resetsAt: null,
    });
  }

  const identity = account.email || account.id;
  return {
    key: `cpa_${sha256(`${hub.id}:claude:${account.id}`).slice(0, 24)}`,
    fingerprint: sha256(identity.toLowerCase()),
    sourceKind: "cliproxyapi",
    sourceId: hub.id,
    sourceName: hub.name,
    sourceAccountId: account.id,
    providerId: "claude",
    providerLabel: "Claude 号池",
    displayName: account.email ? maskIdentity(account.email) : maskIdentity(account.id),
    planLabel: "Claude 订阅",
    checkedAt,
    lastServedAt: null,
    stale: false,
    error: null,
    windows,
    balances,
    resetCredits: null,
    canRedeemResetCredit: false,
  };
}

async function probeAntigravityAccount(
  hub: StoredHub,
  account: CpaAuthFile,
  fetchFn: typeof fetch,
  checkedAt: string,
): Promise<PoolAccountReading> {
  const project = account.project_id?.trim();
  if (!project) {
    throw new Error("未配置 Antigravity project_id");
  }
  const header: Record<string, string> = {
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "User-Agent": `antigravity/1.0 (${process.platform}; ${process.arch})`,
  };
  const body = await proxyApiCall(
    hub,
    account,
    header,
    ANTIGRAVITY_SUMMARY_URL,
    { project },
    fetchFn,
  );
  const parsed = JSON.parse(body) as {
    buckets?: Array<{
      modelId?: string;
      remainingFraction?: number;
      resetTime?: string;
      tokenType?: string;
    }>;
    models?: Record<
      string,
      {
        displayName?: string;
        quotaInfo?: { remainingFraction?: number; resetTime?: string };
      }
    >;
  };

  const windows: PoolWindowReading[] = [];
  const buckets = Array.isArray(parsed.buckets) ? parsed.buckets : [];
  for (const bucket of buckets) {
    if (typeof bucket.remainingFraction !== "number") continue;
    const model = (bucket.modelId ?? "Antigravity").trim();
    const remainingPct = clampPct(bucket.remainingFraction * 100);
    const usedPct = clampPct(100 - remainingPct);
    const poolGroup = /claude|gpt/i.test(model) ? "Claude & GPT" : /gemini/i.test(model) ? "Gemini" : model;
    const id = `${poolGroup.toLowerCase().replace(/[^a-z0-9]+/g, "_")}:five_hour`;
    if (!windows.some((w) => w.id === id)) {
      windows.push({
        id,
        label: `${poolGroup} · 配额`,
        shortLabel: poolGroup.split(/\s+/)[0],
        poolGroup,
        tier: "session",
        usedPct,
        remainingPct,
        resetsAt: epochOrIsoToIso(bucket.resetTime),
      });
    }
  }
  if (windows.length === 0 && parsed.models && typeof parsed.models === "object") {
    for (const [modelId, info] of Object.entries(parsed.models)) {
      const frac = info?.quotaInfo?.remainingFraction;
      if (typeof frac !== "number") continue;
      const poolGroup = /claude|gpt/i.test(modelId) ? "Claude & GPT" : /gemini/i.test(modelId) ? "Gemini" : modelId;
      const id = `${poolGroup.toLowerCase().replace(/[^a-z0-9]+/g, "_")}:five_hour`;
      if (windows.some((w) => w.id === id)) continue;
      const remainingPct = clampPct(frac * 100);
      windows.push({
        id,
        label: `${poolGroup} · 配额`,
        shortLabel: poolGroup.split(/\s+/)[0],
        poolGroup,
        tier: "session",
        usedPct: clampPct(100 - remainingPct),
        remainingPct,
        resetsAt: epochOrIsoToIso(info.quotaInfo?.resetTime),
      });
    }
  }

  const identity = account.email || account.id;
  return {
    key: `cpa_${sha256(`${hub.id}:antigravity:${account.id}`).slice(0, 24)}`,
    fingerprint: sha256(identity.toLowerCase()),
    sourceKind: "cliproxyapi",
    sourceId: hub.id,
    sourceName: hub.name,
    sourceAccountId: account.id,
    providerId: "antigravity",
    providerLabel: "Antigravity 号池",
    displayName: account.email ? maskIdentity(account.email) : maskIdentity(account.id),
    planLabel: "Antigravity",
    checkedAt,
    lastServedAt: null,
    stale: false,
    error: windows.length === 0 ? "未返回 Antigravity 配额窗口" : null,
    windows,
    balances: [],
    resetCredits: null,
    canRedeemResetCredit: false,
  };
}

async function probeGrokAccount(
  hub: StoredHub,
  account: CpaAuthFile,
  fetchFn: typeof fetch,
  checkedAt: string,
): Promise<PoolAccountReading> {
  const header: Record<string, string> = {
    Authorization: "Bearer $TOKEN$",
    "x-xai-token-auth": "xai-grok-cli",
    "x-grok-client-version": "1.0.77",
    "User-Agent": "grok-cli/1.0.77",
  };
  const body = await proxyApiCall(hub, account, header, GROK_USAGE_URL, undefined, fetchFn);
  const parsed = JSON.parse(body) as {
    used_percent?: number;
    remaining_percent?: number;
    reset_at?: string | number | null;
  };
  const windows: PoolWindowReading[] = [];
  if (typeof parsed.used_percent === "number" || typeof parsed.remaining_percent === "number") {
    const usedPct =
      typeof parsed.used_percent === "number"
        ? clampPct(parsed.used_percent)
        : clampPct(100 - (parsed.remaining_percent ?? 0));
    windows.push({
      id: "five_hour",
      label: "配额窗口",
      shortLabel: "Grok",
      poolGroup: null,
      tier: "session",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: epochOrIsoToIso(parsed.reset_at),
    });
  }
  const identity = account.email || account.id;
  return {
    key: `cpa_${sha256(`${hub.id}:grok:${account.id}`).slice(0, 24)}`,
    fingerprint: sha256(identity.toLowerCase()),
    sourceKind: "cliproxyapi",
    sourceId: hub.id,
    sourceName: hub.name,
    sourceAccountId: account.id,
    providerId: "grok",
    providerLabel: "Grok 号池",
    displayName: account.email ? maskIdentity(account.email) : maskIdentity(account.id),
    planLabel: "Grok",
    checkedAt,
    lastServedAt: null,
    stale: false,
    error: null,
    windows,
    balances: [],
    resetCredits: null,
    canRedeemResetCredit: false,
  };
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

const SUPPORTED_PROVIDERS = new Set(["codex", "claude", "antigravity", "xai"]);

export async function readCliproxyHubQuotas(
  hub: StoredHub,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ status: SourceStatus; accounts: PoolAccountReading[] }> {
  const checkedAt = new Date().toISOString();
  if (!hub.enabled) {
    return {
      status: {
        id: hub.id,
        kind: "cliproxyapi",
        name: hub.name,
        enabled: false,
        status: "disabled",
        accountCount: 0,
        message: "已停用",
        checkedAt,
      },
      accounts: [],
    };
  }
  if (!hub.managementKey.trim()) {
    return {
      status: {
        id: hub.id,
        kind: "cliproxyapi",
        name: hub.name,
        enabled: true,
        status: "error",
        accountCount: 0,
        message: "尚未配置管理密钥（Management Key）",
        checkedAt,
      },
      accounts: [],
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let files: CpaAuthFile[];
  try {
    const raw = (await managementRequest(hub, "auth-files", undefined, fetchFn)) as {
      files?: CpaAuthFile[];
    };
    files = Array.isArray(raw?.files) ? raw.files : [];
  } catch (error) {
    return {
      status: {
        id: hub.id,
        kind: "cliproxyapi",
        name: hub.name,
        enabled: true,
        status: "error",
        accountCount: 0,
        message: safeErrorCode(error),
        checkedAt,
      },
      accounts: [],
    };
  }

  const readable = files.filter((file) => !file.disabled && SUPPORTED_PROVIDERS.has(file.provider));
  let authAborted = false;

  const accounts = await runPool(readable, PROBE_CONCURRENCY, async (account): Promise<PoolAccountReading> => {
    const provider = normalizeProvider(account.provider);
    if (authAborted) {
      return {
        key: `cpa_${sha256(`${hub.id}:${provider.id}:${account.id}`).slice(0, 24)}`,
        fingerprint: sha256((account.email || account.id).toLowerCase()),
        sourceKind: "cliproxyapi",
        sourceId: hub.id,
        sourceName: hub.name,
        sourceAccountId: account.id,
        providerId: provider.id,
        providerLabel: provider.label,
        displayName: account.email ? maskIdentity(account.email) : maskIdentity(account.id),
        planLabel: null,
        checkedAt,
        lastServedAt: null,
        stale: false,
        error: "Hub 鉴权失败，已跳过探测",
        windows: [],
        balances: [],
        resetCredits: null,
        canRedeemResetCredit: false,
      };
    }
    try {
      if (account.provider === "codex") return await probeCodexAccount(hub, account, fetchFn, checkedAt);
      if (account.provider === "claude") return await probeClaudeAccount(hub, account, fetchFn, checkedAt);
      if (account.provider === "antigravity") return await probeAntigravityAccount(hub, account, fetchFn, checkedAt);
      return await probeGrokAccount(hub, account, fetchFn, checkedAt);
    } catch (error) {
      if (error instanceof HubHttpError && (error.status === 401 || error.status === 403)) {
        authAborted = true;
      }
      return {
        key: `cpa_${sha256(`${hub.id}:${provider.id}:${account.id}`).slice(0, 24)}`,
        fingerprint: sha256((account.email || account.id).toLowerCase()),
        sourceKind: "cliproxyapi",
        sourceId: hub.id,
        sourceName: hub.name,
        sourceAccountId: account.id,
        providerId: provider.id,
        providerLabel: provider.label,
        displayName: account.email ? maskIdentity(account.email) : maskIdentity(account.id),
        planLabel: null,
        checkedAt,
        lastServedAt: null,
        stale: false,
        error: safeErrorCode(error),
        windows: [],
        balances: [],
        resetCredits: null,
        canRedeemResetCredit: false,
      };
    }
  });

  return {
    status: {
      id: hub.id,
      kind: "cliproxyapi",
      name: hub.name,
      enabled: true,
      status: authAborted ? "error" : "ok",
      accountCount: accounts.length,
      message: authAborted
        ? "管理接口鉴权失败，已中止探测"
        : `共发现 ${accounts.length} 个已启用账号`,
      checkedAt,
    },
    accounts,
  };
}

export async function testCliproxyHub(
  input: { url: string; managementKey: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; accountCount: number; message: string }> {
  if (!input.managementKey.trim()) {
    return { ok: false, accountCount: 0, message: "请输入 CLIProxyAPI 管理密钥。" };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const raw = (await managementRequest(input, "auth-files", undefined, fetchFn)) as {
      files?: CpaAuthFile[];
    };
    const files = Array.isArray(raw?.files) ? raw.files : [];
    const active = files.filter((f) => !f.disabled && SUPPORTED_PROVIDERS.has(f.provider));
    return {
      ok: true,
      accountCount: active.length,
      message: `连接成功：共检测到 ${files.length} 个凭证，其中 ${active.length} 个支持配额聚合。`,
    };
  } catch (error) {
    return { ok: false, accountCount: 0, message: safeErrorCode(error) };
  }
}

export async function consumeCliproxyResetCredit(
  hub: StoredHub,
  accountId: string,
  creditId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
  warning: string | null;
}> {
  const fetchFn = options.fetchImpl ?? fetch;
  const raw = (await managementRequest(hub, "auth-files", undefined, fetchFn)) as {
    files?: CpaAuthFile[];
  };
  const account = (raw?.files ?? []).find((f) => f.id === accountId);
  if (!account || account.disabled || account.provider !== "codex") {
    throw new Error("未找到对应的已启用 Codex 账号。");
  }
  const header: Record<string, string> = {
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  };
  const body = await proxyApiCall(
    hub,
    account,
    header,
    `${CODEX_CREDIT_URL}/consume`,
    {
      redeem_request_id: creditRedeemRequestId(
        account.id_token?.chatgpt_account_id ?? account.id,
        creditId,
      ),
      credit_id: creditId,
    },
    fetchFn,
  );
  const parsed = JSON.parse(body) as { code?: string };
  const map = {
    reset: "reset",
    nothing_to_reset: "nothingToReset",
    no_credit: "noCredit",
    already_redeemed: "alreadyRedeemed",
  } as const;
  const outcome = parsed.code && parsed.code in map ? map[parsed.code as keyof typeof map] : null;
  if (!outcome) throw new Error("上游返回了无法识别的重置券结果。");
  if (outcome !== "reset" && outcome !== "alreadyRedeemed") {
    return { outcome, warning: null };
  }
  try {
    await managementRequest(hub, "reset-quota", { auth_index: account.auth_index }, fetchFn);
    return { outcome, warning: null };
  } catch {
    return {
      outcome,
      warning: "重置券已兑换，但未能清除 Hub 冷却状态，路由将在冷却结束后恢复。",
    };
  }
}
