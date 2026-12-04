import { createHash } from "node:crypto";
import type {
  PoolAccountReading,
  PoolBalanceReading,
  PoolWindowReading,
  SourceStatus,
} from "../../shared/contracts";
import { clampPct, maskIdentity } from "../../shared/aggregate";
import type { StoredSub2Api } from "../store";

const REQUEST_TIMEOUT_MS = 12_000;

interface Sub2ApiSubscriptionSummaryItem {
  id?: number;
  group_id?: number;
  group_name?: string;
  status?: string;
  daily_used_usd?: number;
  daily_limit_usd?: number;
  weekly_used_usd?: number;
  weekly_limit_usd?: number;
  monthly_used_usd?: number;
  monthly_limit_usd?: number;
  expires_at?: string | null;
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
  used: number | undefined,
  limit: number | undefined,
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
    const token = await resolveAccessToken(site, fetchFn);
    const [summaryRes, meRes] = await Promise.all([
      sub2ApiJson<
        { subscriptions?: Sub2ApiSubscriptionSummaryItem[]; items?: Sub2ApiSubscriptionSummaryItem[] } | Sub2ApiSubscriptionSummaryItem[]
      >(baseUrl, "/api/v1/subscriptions/summary", token, undefined, fetchFn).catch(() => []),
      sub2ApiJson<{ email?: string; username?: string; balance?: number }>(
        baseUrl,
        "/api/v1/auth/me",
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
    const balance =
      typeof meRes?.balance === "number" && Number.isFinite(meRes.balance)
        ? ({
            id: "balance",
            label: "账户余额",
            used: null,
            remaining: meRes.balance,
            limit: null,
            unit: "usd",
            resetsAt: null,
          } satisfies PoolBalanceReading)
        : null;

    const accounts: PoolAccountReading[] = [];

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

      const balances: PoolBalanceReading[] = [];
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
      }
      if (idx === 0 && balance) balances.push(balance);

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
        planLabel: sub.status === "active" ? "生效中" : sub.status || null,
        checkedAt,
        lastServedAt: null,
        stale: false,
        error: null,
        windows,
        balances,
        resetCredits: null,
        canRedeemResetCredit: false,
      });
    }

    if (accounts.length === 0 && balance) {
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
        planLabel: "余额账户",
        checkedAt,
        lastServedAt: null,
        stale: false,
        error: null,
        windows: [],
        balances: [balance],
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
        message: accounts.length ? `已读取 ${accounts.length} 个订阅/余额项` : "已连接（无活跃订阅）",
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
