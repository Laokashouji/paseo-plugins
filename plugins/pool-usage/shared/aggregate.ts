import type {
  AggregatedWindow,
  PoolAccountReading,
  PoolBalanceReading,
  PoolTone,
  PoolWindowReading,
  ProviderPoolSummary,
  WindowSegment,
} from "./contracts";

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function toneFromUsedPct(usedPct: number): PoolTone {
  if (!Number.isFinite(usedPct)) return "default";
  if (usedPct > 90) return "danger";
  if (usedPct >= 70) return "warning";
  return "ok";
}

export function maskIdentity(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "未命名账号";
  const at = trimmed.indexOf("@");
  if (at > 0) {
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1);
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***@${domain}`;
  }
  if (trimmed.length <= 6) return trimmed;
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
}

const PROVIDER_META: Record<string, { id: string; label: string }> = {
  codex: { id: "codex", label: "Codex 号池" },
  openai: { id: "codex", label: "Codex 号池" },
  chatgpt: { id: "codex", label: "Codex 号池" },
  claude: { id: "claude", label: "Claude 号池" },
  anthropic: { id: "claude", label: "Claude 号池" },
  claudeagent: { id: "claude", label: "Claude 号池" },
  antigravity: { id: "antigravity", label: "Antigravity 号池" },
  "agy-cli": { id: "antigravity", label: "Antigravity 号池" },
  gemini: { id: "gemini", label: "Gemini 号池" },
  xai: { id: "grok", label: "Grok 号池" },
  grok: { id: "grok", label: "Grok 号池" },
  sub2api: { id: "sub2api", label: "Sub2API 号池" },
};

export function normalizeProvider(raw: string): { id: string; label: string } {
  const key = raw.trim().toLowerCase();
  if (PROVIDER_META[key]) return PROVIDER_META[key];
  const clean = key.replace(/[^a-z0-9._-]+/g, "-") || "custom";
  return { id: clean, label: `${raw.trim() || "自定义"} 号池` };
}

function parseMillis(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Deduplicates accounts across multiple sources (e.g. same login seen in both Magpie and CLIProxyAPI).
 * Keeps the reading with more complete/fresh data and merges source attribution labels.
 */
export function deduplicateAccounts(accounts: readonly PoolAccountReading[]): PoolAccountReading[] {
  const byFingerprint = new Map<string, PoolAccountReading>();
  const unique: PoolAccountReading[] = [];

  for (const account of accounts) {
    if (!account.fingerprint) {
      unique.push(account);
      continue;
    }
    const dedupeKey = `${account.providerId}:${account.fingerprint}`;
    const existing = byFingerprint.get(dedupeKey);
    if (!existing) {
      byFingerprint.set(dedupeKey, account);
      continue;
    }
    const existingScore =
      (existing.error ? 0 : 100) +
      (existing.stale ? 0 : 50) +
      existing.windows.length * 10 +
      (existing.canRedeemResetCredit ? 5 : 0);
    const nextScore =
      (account.error ? 0 : 100) +
      (account.stale ? 0 : 50) +
      account.windows.length * 10 +
      (account.canRedeemResetCredit ? 5 : 0);

    const winner =
      nextScore > existingScore ||
      (nextScore === existingScore && (parseMillis(account.checkedAt) ?? 0) > (parseMillis(existing.checkedAt) ?? 0))
        ? account
        : existing;
    const loser = winner === account ? existing : account;

    const mergedSource =
      winner.sourceName === loser.sourceName || winner.sourceName.includes(loser.sourceName)
        ? winner.sourceName
        : `${winner.sourceName} + ${loser.sourceName}`;

    byFingerprint.set(dedupeKey, {
      ...winner,
      sourceName: mergedSource,
      resetCredits: winner.resetCredits ?? loser.resetCredits,
      canRedeemResetCredit: winner.canRedeemResetCredit || loser.canRedeemResetCredit,
      lastServedAt:
        (parseMillis(winner.lastServedAt) ?? 0) >= (parseMillis(loser.lastServedAt) ?? 0)
          ? winner.lastServedAt
          : loser.lastServedAt,
    });
  }

  return [...byFingerprint.values(), ...unique];
}

function findMatchingWeeklyWindow(
  account: PoolAccountReading,
  sessionWindow: PoolWindowReading,
): PoolWindowReading | null {
  if (sessionWindow.tier !== "session") return null;
  const samePool = account.windows.find(
    (w) => w.tier === "weekly" && (w.poolGroup ?? null) === (sessionWindow.poolGroup ?? null),
  );
  if (samePool) return samePool;
  if (!sessionWindow.poolGroup) {
    return account.windows.find((w) => w.tier === "weekly" && !w.poolGroup) ?? null;
  }
  return null;
}

const TIER_ORDER: Record<PoolWindowReading["tier"], number> = {
  session: 1,
  daily: 2,
  weekly: 3,
  monthly: 4,
  other: 5,
};

function compareSegmentsBySoonestRefill(a: WindowSegment, b: WindowSegment, nowMs: number): number {
  const aMs = parseMillis(a.effectiveRefillAt);
  const bMs = parseMillis(b.effectiveRefillAt);
  const aFuture = aMs !== null && aMs > nowMs ? aMs : Number.POSITIVE_INFINITY;
  const bFuture = bMs !== null && bMs > nowMs ? bMs : Number.POSITIVE_INFINITY;
  if (aFuture !== bFuture) return aFuture - bFuture;
  if (b.effectiveRemainingPct !== a.effectiveRemainingPct) {
    return b.effectiveRemainingPct - a.effectiveRemainingPct;
  }
  return a.displayName.localeCompare(b.displayName);
}

function aggregateBalances(accounts: readonly PoolAccountReading[]): PoolBalanceReading[] {
  const grouped = new Map<string, PoolBalanceReading>();
  for (const account of accounts) {
    for (const bal of account.balances) {
      const key = `${bal.id}:${bal.unit}`;
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, { ...bal });
        continue;
      }
      grouped.set(key, {
        ...existing,
        used:
          existing.used !== null || bal.used !== null ? (existing.used ?? 0) + (bal.used ?? 0) : null,
        remaining:
          existing.remaining !== null || bal.remaining !== null
            ? (existing.remaining ?? 0) + (bal.remaining ?? 0)
            : null,
        limit:
          existing.limit !== null || bal.limit !== null
            ? (existing.limit ?? 0) + (bal.limit ?? 0)
            : null,
      });
    }
  }
  return [...grouped.values()];
}

/**
 * Aggregates deduplicated accounts into T3-Code-style provider pools with:
 * - Weekly-exhausted clamping for 5-hour session windows
 * - Segment ordering by soonest refill
 * - Next reset time and capacity gain estimation
 */
export function aggregatePools(
  rawAccounts: readonly PoolAccountReading[],
  nowMs = Date.now(),
): ProviderPoolSummary[] {
  const accounts = deduplicateAccounts(rawAccounts);
  const byProvider = new Map<string, PoolAccountReading[]>();
  for (const account of accounts) {
    const list = byProvider.get(account.providerId) ?? [];
    list.push(account);
    byProvider.set(account.providerId, list);
  }

  const summaries: ProviderPoolSummary[] = [];

  for (const [providerId, group] of byProvider) {
    const providerLabel = group[0].providerLabel;
    const sources = [...new Set(group.map((a) => a.sourceName))];
    const healthyCount = group.filter((a) => !a.error).length;
    const errorCount = group.length - healthyCount;
    const totalResetCredits = group.reduce(
      (sum, a) => sum + (a.resetCredits?.availableCount ?? 0),
      0,
    );

    const windowMeta = new Map<
      string,
      { label: string; shortLabel: string; poolGroup: string | null; tier: PoolWindowReading["tier"] }
    >();
    for (const account of group) {
      for (const win of account.windows) {
        if (!windowMeta.has(win.id)) {
          windowMeta.set(win.id, {
            label: win.label,
            shortLabel: win.shortLabel,
            poolGroup: win.poolGroup,
            tier: win.tier,
          });
        }
      }
    }

    const aggregatedWindows: AggregatedWindow[] = [];

    for (const [windowId, meta] of windowMeta) {
      const segments: WindowSegment[] = [];

      for (const account of group) {
        const win = account.windows.find((w) => w.id === windowId);
        if (!win) continue;

        const weekly = findMatchingWeeklyWindow(account, win);
        const blockedByWeekly = weekly !== null && weekly.remainingPct <= 0.05;
        const effectiveRemainingPct = blockedByWeekly ? 0 : clampPct(win.remainingPct);
        const effectiveUsedPct = clampPct(100 - effectiveRemainingPct);

        // When blocked by weekly exhaustion, effective refill waits until both weekly and exhausted session reset.
        let effectiveRefillAt = win.resetsAt;
        if (blockedByWeekly && weekly?.resetsAt) {
          const weekMs = parseMillis(weekly.resetsAt);
          const sessMs = parseMillis(win.resetsAt);
          if (win.remainingPct <= 0.05 && sessMs !== null && weekMs !== null) {
            effectiveRefillAt = sessMs > weekMs ? win.resetsAt : weekly.resetsAt;
          } else {
            effectiveRefillAt = weekly.resetsAt;
          }
        }

        segments.push({
          accountKey: account.key,
          displayName: account.displayName,
          sourceName: account.sourceName,
          sourceKind: account.sourceKind,
          sourceId: account.sourceId,
          sourceAccountId: account.sourceAccountId,
          planLabel: account.planLabel,
          remainingPct: clampPct(win.remainingPct),
          effectiveRemainingPct,
          usedPct: effectiveUsedPct,
          resetsAt: win.resetsAt,
          effectiveRefillAt,
          blockedByWeekly,
          tone: toneFromUsedPct(effectiveUsedPct),
          resetCreditCount: account.resetCredits?.availableCount ?? 0,
          nextCreditId: account.resetCredits?.nextCreditId ?? null,
          canRedeemResetCredit: account.canRedeemResetCredit,
          lastServedAt: account.lastServedAt,
        });
      }

      if (segments.length === 0) continue;
      segments.sort((a, b) => compareSegmentsBySoonestRefill(a, b, nowMs));

      const totalRemaining = segments.reduce((sum, s) => sum + s.effectiveRemainingPct, 0);
      const pooledRemainingPct = clampPct(totalRemaining / segments.length);
      const pooledUsedPct = clampPct(100 - pooledRemainingPct);
      const activeAccounts = segments.filter((s) => s.effectiveRemainingPct > 0.05).length;

      // Estimate earliest meaningful refill: earliest future reset among accounts that will regain quota.
      let earliestMs: number | null = null;
      let earliestIso: string | null = null;
      for (const seg of segments) {
        const spent = 100 - seg.effectiveRemainingPct;
        if (spent <= 0.1) continue;
        const ms = parseMillis(seg.effectiveRefillAt);
        if (ms === null || ms <= nowMs) continue;
        if (earliestMs === null || ms < earliestMs) {
          earliestMs = ms;
          earliestIso = seg.effectiveRefillAt;
        }
      }

      let nextResetGainPct: number | null = null;
      if (earliestMs !== null) {
        // Count accounts resetting within 2 minutes of the earliest reset timestamp.
        let restoredSum = 0;
        for (const seg of segments) {
          const ms = parseMillis(seg.effectiveRefillAt);
          if (ms === null || Math.abs(ms - earliestMs) > 120_000) continue;
          const gain = seg.blockedByWeekly ? Math.max(seg.remainingPct, 100 - seg.effectiveRemainingPct) : 100 - seg.effectiveRemainingPct;
          restoredSum += Math.min(100, Math.max(0, gain));
        }
        nextResetGainPct = clampPct(restoredSum / segments.length);
      }

      aggregatedWindows.push({
        id: windowId,
        label: meta.label,
        shortLabel: meta.shortLabel,
        poolGroup: meta.poolGroup,
        tier: meta.tier,
        pooledRemainingPct,
        pooledUsedPct,
        tone: toneFromUsedPct(pooledUsedPct),
        activeAccounts,
        totalAccounts: segments.length,
        nextResetAt: earliestIso,
        nextResetGainPct,
        segments,
      });
    }

    aggregatedWindows.sort(
      (a, b) =>
        (a.poolGroup ?? "").localeCompare(b.poolGroup ?? "") ||
        TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
        a.label.localeCompare(b.label),
    );

    summaries.push({
      providerId,
      providerLabel,
      accountCount: group.length,
      healthyCount,
      errorCount,
      totalResetCredits,
      sources,
      windows: aggregatedWindows,
      balances: aggregateBalances(group),
      accounts: group,
    });
  }

  return summaries.sort((a, b) => b.accountCount - a.accountCount || a.providerLabel.localeCompare(b.providerLabel));
}

export function formatRelativeCountdown(iso: string | null | undefined, nowMs = Date.now()): string {
  const ms = parseMillis(iso);
  if (ms === null) return "未知";
  const diffSec = Math.round((ms - nowMs) / 1000);
  if (diffSec <= 0) return "即将重置";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${Math.max(1, mins)} 分钟后`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}
