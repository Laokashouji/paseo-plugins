import { randomUUID } from "node:crypto";
import type {
  UsageAccount,
  UsageBalance,
  UsageDetail,
  UsageReport,
} from "@getpaseo/plugin/server/usage";
import {
  balanceToneFromRemaining,
  toneFromUsedPct as paseoToneFromUsedPct,
  usedPctOf,
  windowFromUsedPct,
} from "@getpaseo/plugin/server/usage";
import {
  aggregatePools,
  formatRelativeCountdown,
} from "../shared/aggregate";
import type {
  PoolAccountReading,
  PoolSnapshot,
  ProviderPoolSummary,
  SourceStatus,
  SourcesPublicConfig,
} from "../shared/contracts";
import {
  consumeCliproxyResetCredit,
  readCliproxyHubQuotas,
  testCliproxyHub,
} from "./adapters/cliproxyapi";
import { readMagpieQuotas } from "./adapters/magpie";
import { readSub2ApiQuotas, testSub2ApiSite } from "./adapters/sub2api";
import { PoolConfigStore, toPublicConfig } from "./store";

const CACHE_TTL_MS = 45_000;

export interface ServiceDeps {
  fetchImpl?: typeof fetch;
  magpieConfigDir?: string;
}

export class PoolUsageService {
  private cache: { at: number; snapshot: PoolSnapshot } | null = null;
  private inflight: Promise<PoolSnapshot> | null = null;

  constructor(
    readonly store = new PoolConfigStore(),
    private readonly deps: ServiceDeps = {},
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  async readPublicConfig(): Promise<SourcesPublicConfig> {
    return toPublicConfig(await this.store.read());
  }

  async snapshot(force = false): Promise<PoolSnapshot> {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.snapshot;
    }
    if (!force && this.inflight) return this.inflight;

    const job = this.collectSnapshot()
      .then((snapshot) => {
        this.cache = { at: Date.now(), snapshot };
        return snapshot;
      })
      .finally(() => {
        if (this.inflight === job) this.inflight = null;
      });
    this.inflight = job;
    return job;
  }

  private async collectSnapshot(): Promise<PoolSnapshot> {
    const config = await this.store.read();
    const checkedAt = new Date().toISOString();

    const jobs: Array<Promise<{ status: SourceStatus; accounts: PoolAccountReading[] }>> = [
      readMagpieQuotas(config.magpie, this.deps),
      ...config.hubs.map((hub) => readCliproxyHubQuotas(hub, this.deps)),
      ...config.sub2apis.map((site) => readSub2ApiQuotas(site, this.deps)),
    ];

    const results = await Promise.all(jobs);
    const statuses = results.map((r) => r.status);
    const allAccounts = results.flatMap((r) => r.accounts);
    const pools = aggregatePools(allAccounts);
    const totalAccounts = pools.reduce((sum, p) => sum + p.accountCount, 0);

    return {
      checkedAt,
      pools,
      sources: statuses,
      totalAccounts,
    };
  }

  // --- Config mutations ---

  async saveMagpie(input: {
    enabled: boolean;
    url: string;
    allowOfflineCache: boolean;
    apiKey?: string;
  }): Promise<SourcesPublicConfig> {
    const next = await this.store.update((current) => ({
      ...current,
      magpie: {
        enabled: input.enabled,
        url: input.url.trim(),
        allowOfflineCache: input.allowOfflineCache,
        apiKey: input.apiKey === undefined ? current.magpie.apiKey : input.apiKey.trim(),
      },
    }));
    this.invalidate();
    return toPublicConfig(next);
  }

  async savePreferences(input: {
    exposePoolSummaryInUsage: boolean;
    exposeIndividualAccountsInUsage: boolean;
  }): Promise<SourcesPublicConfig> {
    const next = await this.store.update((current) => ({
      ...current,
      preferences: input,
    }));
    return toPublicConfig(next);
  }

  async upsertHub(input: {
    id?: string;
    name: string;
    url: string;
    enabled: boolean;
    managementKey?: string;
  }): Promise<SourcesPublicConfig> {
    const next = await this.store.update((current) => {
      const id = input.id?.trim() || `hub_${randomUUID().slice(0, 8)}`;
      const existing = current.hubs.find((h) => h.id === id);
      const managementKey =
        input.managementKey === undefined
          ? (existing?.managementKey ?? "")
          : input.managementKey.trim();
      const entry = {
        id,
        name: input.name.trim(),
        url: input.url.trim(),
        enabled: input.enabled,
        managementKey,
      };
      const hubs = existing
        ? current.hubs.map((h) => (h.id === id ? entry : h))
        : [...current.hubs, entry];
      return { ...current, hubs };
    });
    this.invalidate();
    return toPublicConfig(next);
  }

  async removeHub(id: string): Promise<SourcesPublicConfig> {
    const next = await this.store.update((current) => ({
      ...current,
      hubs: current.hubs.filter((h) => h.id !== id),
    }));
    this.invalidate();
    return toPublicConfig(next);
  }

  async testHub(input: { id?: string; url: string; managementKey?: string }) {
    let managementKey = input.managementKey?.trim() ?? "";
    if (!managementKey && input.id) {
      const cfg = await this.store.read();
      managementKey = cfg.hubs.find((h) => h.id === input.id)?.managementKey ?? "";
    }
    return testCliproxyHub({ url: input.url, managementKey }, this.deps);
  }

  async upsertSub2Api(input: {
    id?: string;
    name: string;
    url: string;
    email: string;
    enabled: boolean;
    token?: string;
    password?: string;
  }): Promise<SourcesPublicConfig> {
    const next = await this.store.update((current) => {
      const id = input.id?.trim() || `s2a_${randomUUID().slice(0, 8)}`;
      const existing = current.sub2apis.find((s) => s.id === id);
      const entry = {
        id,
        name: input.name.trim(),
        url: input.url.trim(),
        email: input.email.trim(),
        enabled: input.enabled,
        token: input.token === undefined ? (existing?.token ?? "") : input.token.trim(),
        password: input.password === undefined ? (existing?.password ?? "") : input.password,
      };
      const sub2apis = existing
        ? current.sub2apis.map((s) => (s.id === id ? entry : s))
        : [...current.sub2apis, entry];
      return { ...current, sub2apis };
    });
    this.invalidate();
    return toPublicConfig(next);
  }

  async removeSub2Api(id: string): Promise<SourcesPublicConfig> {
    const next = await this.store.update((current) => ({
      ...current,
      sub2apis: current.sub2apis.filter((s) => s.id !== id),
    }));
    this.invalidate();
    return toPublicConfig(next);
  }

  async testSub2Api(input: {
    id?: string;
    url: string;
    email?: string;
    token?: string;
    password?: string;
  }) {
    const cfg = await this.store.read();
    const existing = input.id ? cfg.sub2apis.find((s) => s.id === input.id) : undefined;
    return testSub2ApiSite(
      {
        url: input.url,
        email: input.email?.trim() ?? existing?.email ?? "",
        token: input.token !== undefined ? input.token.trim() : (existing?.token ?? ""),
        password: input.password !== undefined ? input.password : (existing?.password ?? ""),
      },
      this.deps,
    );
  }

  async consumeResetCredit(input: { hubId: string; accountId: string; creditId: string }) {
    const cfg = await this.store.read();
    const hub = cfg.hubs.find((h) => h.id === input.hubId);
    if (!hub) throw new Error("未找到对应的 CLIProxyAPI Hub 配置。");
    const result = await consumeCliproxyResetCredit(hub, input.accountId, input.creditId, this.deps);
    this.invalidate();
    return result;
  }

  // --- Paseo Native UsageSource mapping ---

  async discoverSummaryUsageAccounts(): Promise<UsageAccount[]> {
    const cfg = await this.store.read();
    if (!cfg.preferences.exposePoolSummaryInUsage) return [];
    const snap = await this.snapshot();
    return snap.pools.map((pool) => ({
      key: `pool_${pool.providerId.replace(/[^A-Za-z0-9._-]/g, "_")}`.slice(0, 128),
      label: `${pool.providerLabel}（${pool.accountCount} 账号）`,
      harness: pool.sources.join(" / "),
      input: { providerId: pool.providerId },
    }));
  }

  async fetchSummaryUsageReport(providerId: string): Promise<UsageReport> {
    const snap = await this.snapshot();
    const pool = snap.pools.find((p) => p.providerId === providerId);
    if (!pool) {
      return {
        status: "unavailable",
        problem: { kind: "no_quota", detail: "该号池当前没有可用账号读数。" },
      };
    }
    return poolToUsageReport(pool);
  }

  async discoverIndividualUsageAccounts(): Promise<UsageAccount[]> {
    const cfg = await this.store.read();
    if (!cfg.preferences.exposeIndividualAccountsInUsage) return [];
    const snap = await this.snapshot();
    const accounts: UsageAccount[] = [];
    for (const pool of snap.pools) {
      for (const account of pool.accounts) {
        accounts.push({
          key: account.key.slice(0, 128),
          label: `${pool.providerLabel.replace(/ 号池$/, "")} · ${account.displayName}`,
          harness: account.sourceName,
          input: { accountKey: account.key },
        });
      }
    }
    return accounts;
  }

  async fetchIndividualUsageReport(accountKey: string): Promise<UsageReport> {
    const snap = await this.snapshot();
    for (const pool of snap.pools) {
      const account = pool.accounts.find((a) => a.key === accountKey);
      if (account) return accountToUsageReport(account);
    }
    return {
      status: "unavailable",
      problem: { kind: "no_quota", detail: "未找到该账号的最新配额读数。" },
    };
  }
}

function toUsageBalances(balances: PoolAccountReading["balances"]): UsageBalance[] {
  return balances.map((b) => {
    const pct = usedPctOf(b.used, b.limit);
    return {
      id: b.id,
      label: b.label,
      used: b.used,
      remaining: b.remaining,
      limit: b.limit,
      unit: b.unit,
      resetsAt: b.resetsAt,
      tone: pct !== null ? paseoToneFromUsedPct(pct) : balanceToneFromRemaining(b.remaining),
    };
  });
}

export function poolToUsageReport(pool: ProviderPoolSummary): UsageReport {
  if (pool.windows.length === 0 && pool.balances.length === 0) {
    return {
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: pool.errorCount > 0 ? "所有账号探测均失败，请在「号池聚合配额」查看详情。" : "暂无可展示配额。",
      },
    };
  }

  const windows = pool.windows.map((win, index) =>
    windowFromUsedPct({
      id: win.id,
      label: `${win.label}（${win.activeAccounts}/${win.totalAccounts} 可用）`,
      shortLabel: win.shortLabel,
      summary: index < 2,
      utilizationPct: win.pooledUsedPct,
      resetsAt: win.nextResetAt,
      tone: paseoToneFromUsedPct(win.pooledUsedPct),
    }),
  );

  const details: UsageDetail[] = [
    {
      id: "sources",
      label: "数据来源",
      value: pool.sources.join("、"),
    },
    {
      id: "accounts",
      label: "账号健康度",
      value:
        pool.errorCount > 0
          ? `${pool.healthyCount}/${pool.accountCount} 正常（${pool.errorCount} 异常）`
          : `${pool.accountCount} 个账号全部正常`,
      tone: pool.errorCount > 0 ? "warning" : "ok",
    },
  ];

  const soonestWindow = pool.windows
    .filter((w): w is typeof w & { nextResetAt: string } => Boolean(w.nextResetAt))
    .sort((a, b) => Date.parse(a.nextResetAt) - Date.parse(b.nextResetAt))[0];
  if (soonestWindow) {
    const gain =
      soonestWindow.nextResetGainPct && soonestWindow.nextResetGainPct > 0
        ? `（恢复约 +${Math.round(soonestWindow.nextResetGainPct)}%）`
        : "";
    details.push({
      id: "next-refill",
      label: "最早回血",
      value: `${soonestWindow.shortLabel} · ${formatRelativeCountdown(soonestWindow.nextResetAt)}${gain}`,
    });
  }

  if (pool.totalResetCredits > 0) {
    details.push({
      id: "reset-credits",
      label: "可用重置券",
      value: `${pool.totalResetCredits} 张（可在号池看板兑换）`,
      tone: "ok",
    });
  }

  return {
    status: "available",
    planLabel: `${pool.accountCount} 账号聚合`,
    windows,
    balances: pool.balances.length ? toUsageBalances(pool.balances) : undefined,
    details,
  };
}

export function accountToUsageReport(account: PoolAccountReading): UsageReport {
  if (account.error && account.windows.length === 0 && account.balances.length === 0) {
    return { status: "error", error: account.error };
  }
  const windows = account.windows.map((win, index) =>
    windowFromUsedPct({
      id: win.id,
      label: win.label,
      shortLabel: win.shortLabel,
      summary: index < 2,
      utilizationPct: win.usedPct,
      resetsAt: win.resetsAt,
      tone: paseoToneFromUsedPct(win.usedPct),
    }),
  );
  const details: UsageDetail[] = [
    { id: "source", label: "来源", value: account.sourceName },
  ];
  if (account.resetCredits && account.resetCredits.availableCount > 0) {
    details.push({
      id: "credits",
      label: "重置券",
      value: `${account.resetCredits.availableCount} 张`,
      tone: "ok",
    });
  }
  if (account.stale) {
    details.push({ id: "stale", label: "时效", value: "离线缓存数据", tone: "warning" });
  }
  return {
    status: "available",
    planLabel: account.planLabel ?? undefined,
    windows,
    balances: account.balances.length ? toUsageBalances(account.balances) : undefined,
    details,
  };
}
