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
  classifyAccountError,
  formatRelativeCountdown,
} from "../shared/aggregate";
import type {
  PoolAccountReading,
  PoolPreferences,
  PoolSnapshot,
  PoolSourceKind,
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

// 打开面板模式的短防抖窗口，避免连续切换误触导致重复探测上游
const ON_OPEN_DEBOUNCE_MS = 10_000;
const MIN_INTERVAL_CACHE_MS = 5_000;

export interface SnapshotOptions {
  force?: boolean;
  cachedOnly?: boolean;
}

export interface ServiceDeps {
  fetchImpl?: typeof fetch;
  magpieConfigDir?: string;
  now?: () => number;
}

const UNCONFIGURED_SOURCE_ID = "__unconfigured__";

export class PoolUsageService {
  private cache: {
    at: number;
    snapshot: PoolSnapshot;
    rawAccounts: PoolAccountReading[];
  } | null = null;
  private inflight: Promise<{
    snapshot: PoolSnapshot;
    rawAccounts: PoolAccountReading[];
  }> | null = null;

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

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private emptySnapshot(): PoolSnapshot {
    return {
      checkedAt: "",
      pools: [],
      sources: [],
      totalAccounts: 0,
      fetched: false,
    };
  }

  async snapshot(options: boolean | SnapshotOptions = false): Promise<PoolSnapshot> {
    const entry = await this.snapshotEntry(options);
    return entry.snapshot;
  }

  private async snapshotEntry(
    options: boolean | SnapshotOptions = false,
  ): Promise<{ snapshot: PoolSnapshot; rawAccounts: PoolAccountReading[] }> {
    const opts: SnapshotOptions = typeof options === "boolean" ? { force: options } : options;
    const force = Boolean(opts.force);
    const cachedOnly = Boolean(opts.cachedOnly);

    if (cachedOnly && !force) {
      return this.cache
        ? { snapshot: this.cache.snapshot, rawAccounts: this.cache.rawAccounts }
        : { snapshot: this.emptySnapshot(), rawAccounts: [] };
    }

    const config = await this.store.read();
    const { refreshMode, refreshIntervalSeconds } = config.preferences;

    if (!force && this.cache) {
      if (refreshMode === "manual") {
        return { snapshot: this.cache.snapshot, rawAccounts: this.cache.rawAccounts };
      }
      const ttlMs =
        refreshMode === "interval"
          ? Math.max(MIN_INTERVAL_CACHE_MS, refreshIntervalSeconds * 1000 - 2_000)
          : ON_OPEN_DEBOUNCE_MS;
      if (this.now() - this.cache.at < ttlMs) {
        return { snapshot: this.cache.snapshot, rawAccounts: this.cache.rawAccounts };
      }
    }
    if (!force && this.inflight) return this.inflight;

    const job = this.collectSnapshot()
      .then((collected) => {
        this.cache = { at: this.now(), ...collected };
        return collected;
      })
      .finally(() => {
        if (this.inflight === job) this.inflight = null;
      });
    this.inflight = job;
    return job;
  }

  // 原生配额 discover 复用缓存，避免每次列表探测都触发上游请求
  private async snapshotEntryForUsageDiscover(): Promise<{
    snapshot: PoolSnapshot;
    rawAccounts: PoolAccountReading[];
  }> {
    const config = await this.store.read();
    const { refreshMode } = config.preferences;
    if (refreshMode === "manual") {
      return this.snapshotEntry({ cachedOnly: true });
    }
    if (refreshMode === "on_open" && this.cache) {
      return { snapshot: this.cache.snapshot, rawAccounts: this.cache.rawAccounts };
    }
    return this.snapshotEntry({ force: false });
  }

  // 原生配额 fetch 仅在 daemon 缓存过期或用户点击原生弹窗刷新时被调用：on_open 允许刷新（带 10s 防抖），manual 仍只读缓存
  private async snapshotEntryForUsageFetch(): Promise<{
    snapshot: PoolSnapshot;
    rawAccounts: PoolAccountReading[];
  }> {
    const config = await this.store.read();
    if (config.preferences.refreshMode === "manual") {
      return this.snapshotEntry({ cachedOnly: true });
    }
    return this.snapshotEntry({ force: false });
  }

  private async snapshotForUsageDiscover(): Promise<PoolSnapshot> {
    return (await this.snapshotEntryForUsageDiscover()).snapshot;
  }

  private async snapshotForUsageFetch(): Promise<PoolSnapshot> {
    return (await this.snapshotEntryForUsageFetch()).snapshot;
  }

  private async collectSnapshot(): Promise<{
    snapshot: PoolSnapshot;
    rawAccounts: PoolAccountReading[];
  }> {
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
      snapshot: {
        checkedAt,
        pools,
        sources: statuses,
        totalAccounts,
        fetched: true,
      },
      rawAccounts: allAccounts,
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

  async savePreferences(input: PoolPreferences): Promise<SourcesPublicConfig> {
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

  // --- Paseo Native UsageSource mapping (grouped by source: Magpie / CLIProxyAPI / Sub2API) ---

  async discoverSourceUsageAccounts(kind: PoolSourceKind): Promise<UsageAccount[]> {
    const cfg = await this.store.read();
    if (!cfg.preferences.exposePoolSummaryInUsage) return [];

    // 尚未配置任何 CLIProxyAPI Hub / Sub2API 站点时，各自独立展示一张轻量的「未接入」提示卡片
    if (kind === "cliproxyapi" && cfg.hubs.length === 0) {
      return [
        {
          key: "cliproxyapi_unconfigured",
          harness: "CLIProxyAPI",
          input: { sourceId: UNCONFIGURED_SOURCE_ID },
        },
      ];
    }
    if (kind === "sub2api" && cfg.sub2apis.length === 0) {
      return [
        {
          key: "sub2api_unconfigured",
          harness: "Sub2API",
          input: { sourceId: UNCONFIGURED_SOURCE_ID },
        },
      ];
    }

    const { snapshot: snap, rawAccounts } = await this.snapshotEntryForUsageDiscover();
    const statuses = snap.sources.filter((s) => s.kind === kind && s.enabled);
    if (statuses.length === 0) return [];

    const accounts: UsageAccount[] = [];
    for (const status of statuses) {
      const sourceAccounts = rawAccounts.filter(
        (a) => a.sourceKind === kind && a.sourceId === status.id,
      );
      // 既没有读到任何账号，状态也不是错误（例如 Sub2API 暂无活跃订阅或刚启用的空 Hub）时跳过占位，避免空卡片打扰
      if (sourceAccounts.length === 0 && status.status !== "error") continue;
      const safeId = status.id.replace(/[^A-Za-z0-9._-]/g, "_");
      const key = `${kind}_${safeId}`.slice(0, 128);
      const footerLabel = sourceFooterLabel(kind, status, cfg);
      accounts.push({
        key,
        ...(footerLabel ? { label: footerLabel } : {}),
        harness: status.name,
        input: { sourceId: status.id },
      });
    }
    return accounts;
  }

  async fetchSourceUsageReport(kind: PoolSourceKind, sourceId: string): Promise<UsageReport> {
    if (sourceId === UNCONFIGURED_SOURCE_ID) {
      return unconfiguredSourceUsageReport(kind);
    }
    const { snapshot: snap, rawAccounts } = await this.snapshotEntryForUsageFetch();
    const status = snap.sources.find((s) => s.kind === kind && s.id === sourceId);
    const sourceAccounts = rawAccounts.filter(
      (a) => a.sourceKind === kind && a.sourceId === sourceId,
    );
    if (!status && sourceAccounts.length === 0) {
      return {
        status: "unavailable",
        problem: { kind: "no_quota", detail: "该来源当前没有可用配额读数。" },
      };
    }
    return sourceToUsageReport({
      kind,
      status: status ?? null,
      accounts: sourceAccounts,
    });
  }

  async discoverSummaryUsageAccounts(): Promise<UsageAccount[]> {
    const cfg = await this.store.read();
    if (!cfg.preferences.exposePoolSummaryInUsage) return [];
    const snap = await this.snapshotForUsageDiscover();
    return snap.pools.map((pool) => ({
      key: `pool_${pool.providerId.replace(/[^A-Za-z0-9._-]/g, "_")}`.slice(0, 128),
      label: `${pool.providerLabel}（${pool.accountCount} 账号）`,
      harness: pool.sources.join(" / "),
      input: { providerId: pool.providerId },
    }));
  }

  async fetchSummaryUsageReport(providerId: string): Promise<UsageReport> {
    const snap = await this.snapshotForUsageFetch();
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
    const snap = await this.snapshotForUsageDiscover();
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
    const snap = await this.snapshotForUsageFetch();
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

function unconfiguredSourceUsageReport(kind: PoolSourceKind): UsageReport {
  const target =
    kind === "cliproxyapi"
      ? "可在「设置 → 插件 → 号池聚合配额」添加 Hub"
      : kind === "sub2api"
        ? "可在「设置 → 插件 → 号池聚合配额」添加站点"
        : "可在「设置 → 插件 → 号池聚合配额」开启并配置";
  return {
    status: "available",
    planLabel: "未接入",
    windows: [],
    details: [
      {
        id: "setup",
        label: "接入方式",
        value: target,
      },
    ],
  };
}

function sourceFooterLabel(
  kind: PoolSourceKind,
  status: SourceStatus,
  cfg: Awaited<ReturnType<PoolConfigStore["read"]>>,
): string | undefined {
  if (kind === "magpie") {
    if (status.status === "cached") return "离线缓存";
    const configured = cfg.magpie.url.trim();
    if (configured) {
      try {
        return new URL(configured).host;
      } catch {
        return configured;
      }
    }
    // 本机默认 Magpie 网关无需在卡片底部再加「本地网关」说明
    return undefined;
  }
  return status.name;
}

function shortProviderTitle(kind: PoolSourceKind, providerLabel: string): string {
  let trimmed = providerLabel.trim();
  if (kind === "sub2api") {
    trimmed = trimmed.replace(/^Sub2API\s*·\s*/i, "").trim() || trimmed;
  }
  return trimmed.replace(/\s*号池$/, "").trim() || trimmed;
}

export function sourceToUsageReport(input: {
  kind: PoolSourceKind;
  status: SourceStatus | null;
  accounts: readonly PoolAccountReading[];
}): UsageReport {
  const { kind, status, accounts } = input;
  if (accounts.length === 0) {
    return {
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: status?.message || "该来源当前暂无可展示配额。",
      },
    };
  }

  const pools = aggregatePools(accounts);
  const windows: NonNullable<Extract<UsageReport, { status: "available" }>["windows"]> = [];
  const statusWindows: NonNullable<Extract<UsageReport, { status: "available" }>["windows"]> = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];

  let hasMeasuredQuota = false;
  let summaryCount = 0;
  let soonestMultiAccountRefill: {
    providerShort: string;
    shortLabel: string;
    nextResetAt: string;
    nextResetGainPct: number | null;
  } | null = null;
  let totalResetCredits = 0;
  let hasRedeemableCredits = false;

  for (const pool of pools) {
    const providerShort = shortProviderTitle(kind, pool.providerLabel);
    totalResetCredits += pool.totalResetCredits;
    if (pool.accounts.some((a) => a.canRedeemResetCredit)) {
      hasRedeemableCredits = true;
    }

    for (const win of pool.windows) {
      hasMeasuredQuota = true;
      const countSuffix =
        win.totalAccounts > 1 ? `（${win.activeAccounts}/${win.totalAccounts} 可用）` : "";
      const label = `${providerShort} · ${win.label}${countSuffix}`;
      const shortLabel = `${providerShort} ${win.shortLabel}`.trim();
      windows.push(
        windowFromUsedPct({
          id: `${pool.providerId}:${win.id}`,
          label,
          shortLabel,
          summary: summaryCount < 2,
          utilizationPct: win.pooledUsedPct,
          resetsAt: win.nextResetAt,
          tone: paseoToneFromUsedPct(win.pooledUsedPct),
        }),
      );
      summaryCount++;

      // 单账号窗口的进度条下方已由 Paseo 原生展示精确重置时间，仅在多账号错峰重置时补充汇总恢复预估
      if (win.totalAccounts > 1 && win.nextResetAt) {
        if (
          !soonestMultiAccountRefill ||
          Date.parse(win.nextResetAt) < Date.parse(soonestMultiAccountRefill.nextResetAt)
        ) {
          soonestMultiAccountRefill = {
            providerShort,
            shortLabel: win.shortLabel,
            nextResetAt: win.nextResetAt,
            nextResetGainPct: win.nextResetGainPct,
          };
        }
      }
    }

    for (const bal of toUsageBalances(pool.balances)) {
      hasMeasuredQuota = true;
      const needsPrefix =
        pools.length > 1 &&
        !bal.label.startsWith(providerShort) &&
        !["今日消费", "累计消费", "账户余额"].includes(bal.label);
      balances.push({
        ...bal,
        id: `${pool.providerId}:${bal.id}`,
        label: needsPrefix ? `${providerShort} · ${bal.label}` : bal.label,
      });
    }

    const seenNoteIds = new Set(details.map((d) => d.id));
    for (const acc of pool.accounts) {
      for (const note of acc.notes ?? []) {
        if (seenNoteIds.has(note.id)) continue;
        seenNoteIds.add(note.id);
        details.push({
          id: note.id,
          label: note.label,
          value: note.value,
          tone: note.tone,
        });
      }
    }

    const errored = pool.accounts.filter((a) => Boolean(a.error));
    if (errored.length > 0) {
      const labels = [
        ...new Set(
          errored
            .map((a) =>
              classifyAccountError(a.error, {
                providerId: a.providerId,
                lastServedAt: a.lastServedAt,
              })?.label,
            )
            .filter((v): v is string => Boolean(v)),
        ),
      ];
      const reasonText = labels.join("、") || "额度探测失败";
      if (pool.windows.length === 0 && pool.balances.length === 0) {
        // 与有读数的供应商保持同级展示在主窗口区（无百分比时 Paseo 原生显示「—」且不钉选到侧边栏）
        statusWindows.push({
          id: `${pool.providerId}:status`,
          label: `${providerShort} · ${reasonText}`,
          shortLabel: providerShort,
          summary: false,
          usedPct: null,
          remainingPct: null,
          resetsAt: null,
          tone: "default",
        });
      } else {
        details.push({
          id: `provider-partial:${pool.providerId}`,
          label: `${providerShort} 异常`,
          value: `${errored.length}/${pool.accountCount} 账号 · ${reasonText}`,
          tone: "warning",
        });
      }
    }
  }

  if (!hasMeasuredQuota) {
    const firstErrored = accounts.find((a) => Boolean(a.error));
    return {
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: firstErrored
          ? formatAccountErrorDetail(firstErrored)
          : status?.message || "该来源当前暂无可展示配额。",
      },
    };
  }

  if (soonestMultiAccountRefill) {
    const gain =
      soonestMultiAccountRefill.nextResetGainPct && soonestMultiAccountRefill.nextResetGainPct > 0
        ? `（总可用 +${Math.round(soonestMultiAccountRefill.nextResetGainPct)}%）`
        : "";
    details.push({
      id: "next-refill",
      label: "下次额度恢复",
      value: `${soonestMultiAccountRefill.providerShort} ${soonestMultiAccountRefill.shortLabel} · ${formatRelativeCountdown(soonestMultiAccountRefill.nextResetAt)}${gain}`,
    });
  }

  if (totalResetCredits > 0) {
    details.push({
      id: "reset-credits",
      label: "可用重置券",
      value: hasRedeemableCredits
        ? `${totalResetCredits} 张（可在看板兑换）`
        : `${totalResetCredits} 张`,
      tone: "ok",
    });
  }

  const totalAccounts = pools.reduce((sum, p) => sum + p.accountCount, 0);
  const allUnlimited =
    kind === "sub2api" &&
    windows.length === 0 &&
    accounts.every((a) => a.planLabel === "不限额");
  const planLabel =
    status?.status === "cached"
      ? `离线缓存 · ${totalAccounts} 账号`
      : allUnlimited
        ? "不限额"
        : `${totalAccounts} 账号`;

  return {
    status: "available",
    planLabel,
    windows: [...windows, ...statusWindows],
    balances: balances.length ? balances : undefined,
    details: details.length ? details : undefined,
  };
}

function formatAccountErrorDetail(account: PoolAccountReading): string {
  const raw = (account.error ?? "").trim();
  const classified = classifyAccountError(raw, {
    providerId: account.providerId,
    lastServedAt: account.lastServedAt,
  });
  if (!classified) return "暂无可展示配额。";
  if (classified.kind === "unknown") {
    return `${classified.label}：${raw}`;
  }
  const shortRaw = raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
  return `${classified.label}：${classified.summary}（原始信息：${shortRaw}）`;
}

export function poolToUsageReport(pool: ProviderPoolSummary): UsageReport {
  if (pool.windows.length === 0 && pool.balances.length === 0) {
    const firstErrored = pool.accounts.find((a) => Boolean(a.error));
    return {
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: firstErrored ? formatAccountErrorDetail(firstErrored) : "暂无可展示配额。",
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

  if (pool.errorCount > 0) {
    const labels = [
      ...new Set(
        pool.accounts
          .filter((a) => Boolean(a.error))
          .map((a) =>
            classifyAccountError(a.error, {
              providerId: a.providerId,
              lastServedAt: a.lastServedAt,
            })?.label,
          )
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    if (labels.length > 0) {
      details.push({
        id: "error-reasons",
        label: "异常原因",
        value: labels.join("、"),
        tone: "warning",
      });
    }
  }

  const soonestWindow = pool.windows
    .filter((w): w is typeof w & { nextResetAt: string } => Boolean(w.nextResetAt) && w.totalAccounts > 1)
    .sort((a, b) => Date.parse(a.nextResetAt) - Date.parse(b.nextResetAt))[0];
  if (soonestWindow) {
    const gain =
      soonestWindow.nextResetGainPct && soonestWindow.nextResetGainPct > 0
        ? `（总可用 +${Math.round(soonestWindow.nextResetGainPct)}%）`
        : "";
    details.push({
      id: "next-refill",
      label: "下次额度恢复",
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
    const classified = classifyAccountError(account.error, {
      providerId: account.providerId,
      lastServedAt: account.lastServedAt,
    });
    const detail = formatAccountErrorDetail(account);
    if (
      classified &&
      (classified.kind === "cli_usage_refused_while_serving" ||
        classified.kind === "not_eligible" ||
        classified.kind === "unsupported_quota")
    ) {
      return { status: "unavailable", problem: { kind: "no_quota", detail } };
    }
    return { status: "error", error: detail };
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
