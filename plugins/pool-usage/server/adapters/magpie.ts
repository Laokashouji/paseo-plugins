import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  PoolAccountReading,
  PoolBalanceReading,
  PoolWindowReading,
  SourceStatus,
} from "../../shared/contracts";
import { clampPct, maskIdentity, normalizeProvider } from "../../shared/aggregate";
import type { StoredMagpie } from "../store";

const REQUEST_TIMEOUT_MS = 10_000;

interface MagpieRawWindow {
  name?: string;
  used?: number;
  remaining?: number;
  resetsAt?: string | null;
  pool?: string | null;
  family?: string | null;
}

interface MagpieRawResetItem {
  id?: string;
  until?: string | null;
  expiresAt?: string | null;
}

interface MagpieRawResetsObject {
  count?: number;
  until?: string | null;
  each?: MagpieRawResetItem[];
}

interface MagpieRawEntry {
  provider?: string;
  name?: string;
  kind?: string;
  user?: string;
  alias?: string;
  plan?: string;
  windows?: MagpieRawWindow[];
  balance?: number;
  currency?: string;
  unit?: string;
  readAt?: string;
  lastServedAt?: string | null;
  error?: string;
  resets?: number | MagpieRawResetsObject | null;
  resetCredits?: number | MagpieRawResetsObject | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeIsoOrNull(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseMagpieResetCredits(
  raw: number | MagpieRawResetsObject | null | undefined,
): PoolAccountReading["resetCredits"] {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return {
      availableCount: Math.max(0, Math.trunc(raw)),
      nextCreditId: null,
      nextExpiresAt: null,
    };
  }
  if (!raw || typeof raw !== "object") return null;
  const items = Array.isArray(raw.each) ? raw.each : [];
  const count =
    typeof raw.count === "number" && Number.isFinite(raw.count)
      ? Math.max(0, Math.trunc(raw.count))
      : items.length;
  if (count <= 0) return null;

  const sorted = [...items].sort((a, b) => {
    const am = Date.parse(a.until ?? a.expiresAt ?? "");
    const bm = Date.parse(b.until ?? b.expiresAt ?? "");
    const av = Number.isFinite(am) ? am : Number.POSITIVE_INFINITY;
    const bv = Number.isFinite(bm) ? bm : Number.POSITIVE_INFINITY;
    return av - bv;
  });
  const first = sorted[0];
  const nextExpiresAt =
    normalizeIsoOrNull(first?.until ?? first?.expiresAt) ?? normalizeIsoOrNull(raw.until);
  return {
    availableCount: count,
    nextCreditId: typeof first?.id === "string" && first.id.trim() ? first.id.trim() : null,
    nextExpiresAt,
  };
}

function classifyMagpieWindow(win: MagpieRawWindow): PoolWindowReading | null {
  const rawName = (win.name ?? "").trim();
  const used =
    typeof win.used === "number" && Number.isFinite(win.used)
      ? clampPct(win.used)
      : typeof win.remaining === "number" && Number.isFinite(win.remaining)
        ? clampPct(100 - win.remaining)
        : null;
  if (used === null) return null;
  const remaining =
    typeof win.remaining === "number" && Number.isFinite(win.remaining)
      ? clampPct(win.remaining)
      : clampPct(100 - used);

  const lower = rawName.toLowerCase();
  const poolGroup = (win.pool ?? "").trim() || null;
  const poolSlug = poolGroup ? poolGroup.toLowerCase().replace(/[^a-z0-9]+/g, "_") : "";

  let tier: PoolWindowReading["tier"] = "other";
  let baseId = rawName.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "window";
  let shortTier = "";

  if (/\b5\s*h|5\s*hour|five[_\s-]?hour|session/i.test(lower)) {
    tier = "session";
    baseId = "five_hour";
    shortTier = "5h";
  } else if (/\b7\s*d|7\s*day|week|weekly/i.test(lower)) {
    tier = "weekly";
    baseId = "weekly";
    shortTier = "7d";
  } else if (/\b1\s*d|daily|24\s*h/i.test(lower)) {
    tier = "daily";
    baseId = "daily";
    shortTier = "日";
  } else if (/month|30\s*d/i.test(lower)) {
    tier = "monthly";
    baseId = "monthly";
    shortTier = "月";
  }

  const id = poolSlug ? `${poolSlug}:${baseId}` : baseId;
  const tierZh =
    tier === "session"
      ? "5 小时"
      : tier === "weekly"
        ? "7 天"
        : tier === "daily"
          ? "每日"
          : tier === "monthly"
            ? "每月"
            : rawName || "配额";
  const label = poolGroup ? `${poolGroup} · ${tierZh}` : tierZh;
  const shortLabel = poolGroup
    ? `${poolGroup.split(/\s+/)[0]} ${shortTier || tierZh}`.trim()
    : shortTier || tierZh;

  return {
    id,
    label,
    shortLabel,
    poolGroup,
    tier,
    usedPct: used,
    remainingPct: remaining,
    resetsAt: typeof win.resetsAt === "string" && win.resetsAt ? win.resetsAt : null,
  };
}

function dedupeWindows(windows: PoolWindowReading[]): PoolWindowReading[] {
  const map = new Map<string, PoolWindowReading>();
  for (const win of windows) {
    const existing = map.get(win.id);
    if (!existing || win.usedPct > existing.usedPct) {
      map.set(win.id, win);
    }
  }
  return [...map.values()];
}

function mapMagpieEntry(
  entry: MagpieRawEntry,
  index: number,
  checkedAt: string,
  stale: boolean,
): PoolAccountReading | null {
  const providerRaw = (entry.provider ?? entry.name ?? "").trim();
  if (!providerRaw) return null;
  const provider = normalizeProvider(providerRaw);
  const rawUser = (entry.user ?? "").trim();
  const displayName = (entry.alias ?? "").trim() || (rawUser ? maskIdentity(rawUser) : `账号 #${index + 1}`);
  const fingerprint = rawUser ? sha256(rawUser.toLowerCase()) : null;
  const sourceAccountId = fingerprint ? fingerprint.slice(0, 24) : `${provider.id}-${index}`;
  const key = `magpie_${sha256(`${provider.id}:${rawUser || index}`).slice(0, 24)}`;

  const windows = dedupeWindows(
    (entry.windows ?? [])
      .map((win) => classifyMagpieWindow(win))
      .filter((w): w is PoolWindowReading => w !== null),
  );

  const balances: PoolBalanceReading[] = [];
  if (typeof entry.balance === "number" && Number.isFinite(entry.balance)) {
    const unit =
      entry.unit === "credits" || entry.unit === "requests" || entry.unit === "tokens"
        ? entry.unit
        : "usd";
    balances.push({
      id: "balance",
      label: "账户余额",
      used: null,
      remaining: entry.balance,
      limit: null,
      unit,
      resetsAt: null,
    });
  }

  const resetCredits =
    parseMagpieResetCredits(entry.resetCredits) ?? parseMagpieResetCredits(entry.resets);

  return {
    key,
    fingerprint,
    sourceKind: "magpie",
    sourceId: "magpie",
    sourceName: stale ? "Magpie（离线缓存）" : "Magpie 网关",
    sourceAccountId,
    providerId: provider.id,
    providerLabel: provider.label,
    displayName,
    planLabel: entry.plan?.trim() || null,
    checkedAt: entry.readAt || checkedAt,
    lastServedAt: entry.lastServedAt ?? null,
    stale,
    error: entry.error?.trim() || null,
    windows,
    balances,
    resetCredits,
    canRedeemResetCredit: false,
  };
}

export async function discoverMagpieBaseUrl(
  configuredUrl: string,
  magpieConfigDir = path.join(homedir(), ".config", "magpie"),
): Promise<string> {
  const trimmed = configuredUrl.trim().replace(/\/+$/, "");
  if (trimmed) return trimmed;
  try {
    const gw = JSON.parse(await readFile(path.join(magpieConfigDir, "gateway.json"), "utf8")) as {
      addr?: string;
    };
    if (gw.addr && typeof gw.addr === "string") {
      return gw.addr.startsWith("http://") || gw.addr.startsWith("https://")
        ? gw.addr.replace(/\/+$/, "")
        : `http://${gw.addr}`;
    }
  } catch {
    // Fall back to default local gateway port.
  }
  return "http://127.0.0.1:3425";
}

async function readOfflineCache(
  magpieConfigDir: string,
  checkedAt: string,
): Promise<PoolAccountReading[]> {
  try {
    const raw = JSON.parse(await readFile(path.join(magpieConfigDir, "quotas.json"), "utf8")) as Record<
      string,
      { at?: string; quota?: MagpieRawEntry }
    >;
    const accounts: PoolAccountReading[] = [];
    let index = 0;
    for (const [key, item] of Object.entries(raw)) {
      if (!item || typeof item !== "object" || !item.quota) continue;
      const mapped = mapMagpieEntry(
        {
          ...item.quota,
          user: item.quota.user || (key.includes("@") ? key : undefined),
          readAt: item.quota.readAt || item.at,
        },
        index++,
        checkedAt,
        true,
      );
      if (mapped && (mapped.windows.length > 0 || mapped.balances.length > 0)) {
        accounts.push(mapped);
      }
    }
    return accounts;
  } catch {
    return [];
  }
}

export async function readMagpieQuotas(
  config: StoredMagpie,
  options: {
    fetchImpl?: typeof fetch;
    magpieConfigDir?: string;
  } = {},
): Promise<{ status: SourceStatus; accounts: PoolAccountReading[] }> {
  const checkedAt = new Date().toISOString();
  if (!config.enabled) {
    return {
      status: {
        id: "magpie",
        kind: "magpie",
        name: "Magpie 网关",
        enabled: false,
        status: "disabled",
        accountCount: 0,
        message: "已关闭",
        checkedAt,
      },
      accounts: [],
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const configDir = options.magpieConfigDir ?? path.join(homedir(), ".config", "magpie");
  const baseUrl = await discoverMagpieBaseUrl(config.url, configDir);
  const headers: Record<string, string> = {};
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  try {
    const response = await fetchFn(`${baseUrl}/v1/magpie/quotas`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body = (await response.json()) as { data?: MagpieRawEntry[] };
    const list = Array.isArray(body?.data) ? body.data : [];
    const accounts = list
      .map((entry, idx) => mapMagpieEntry(entry, idx, checkedAt, false))
      .filter((item): item is PoolAccountReading => item !== null);
    return {
      status: {
        id: "magpie",
        kind: "magpie",
        name: "Magpie 网关",
        enabled: true,
        status: "ok",
        accountCount: accounts.length,
        message: accounts.length ? `已连接 ${baseUrl}` : `已连接 ${baseUrl}（暂无配额记录）`,
        checkedAt,
      },
      accounts,
    };
  } catch (error) {
    const code =
      error instanceof Error
        ? (error as { cause?: { code?: string }; code?: string }).cause?.code ||
          (error as { code?: string }).code ||
          error.message
        : "连接失败";

    if (config.allowOfflineCache) {
      const cached = await readOfflineCache(configDir, checkedAt);
      if (cached.length > 0) {
        return {
          status: {
            id: "magpie",
            kind: "magpie",
            name: "Magpie 网关",
            enabled: true,
            status: "cached",
            accountCount: cached.length,
            message: `网关不可达（${code}），已回退本地离线缓存`,
            checkedAt,
          },
          accounts: cached,
        };
      }
    }

    return {
      status: {
        id: "magpie",
        kind: "magpie",
        name: "Magpie 网关",
        enabled: true,
        status: "error",
        accountCount: 0,
        message: `无法连接 Magpie 网关 ${baseUrl}（${code}）`,
        checkedAt,
      },
      accounts: [],
    };
  }
}
