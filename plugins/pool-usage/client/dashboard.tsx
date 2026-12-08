import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { classifyAccountError, formatRelativeCountdown } from "../shared/aggregate";
import {
  consumeResetCredit,
  readSnapshot,
  readSources,
  type AggregatedWindow,
  type PoolAccountReading,
  type PoolBalanceReading,
  type PoolSourceKind,
  type ProviderPoolSummary,
  type RefreshMode,
  type SourceStatus,
  type WindowSegment,
} from "../shared/contracts";
import { ActionButton, CardBox, Chip, tint, toneColor, type Colors } from "./kit";

type SourceFilter = "all" | PoolSourceKind;

const FILTER_OPTIONS: Array<{ id: SourceFilter; label: string }> = [
  { id: "all", label: "全部来源" },
  { id: "magpie", label: "Magpie" },
  { id: "cliproxyapi", label: "CLIProxyAPI" },
  { id: "sub2api", label: "Sub2API" },
];

function formatBalance(balance: PoolBalanceReading): string {
  const formatVal = (n: number) =>
    balance.unit === "usd" ? `$${n.toFixed(2)}` : `${Math.round(n * 100) / 100} ${balance.unit}`;
  if (balance.remaining !== null && balance.limit !== null) {
    return `剩 ${formatVal(balance.remaining)} / ${formatVal(balance.limit)}`;
  }
  if (balance.remaining !== null) return `余额 ${formatVal(balance.remaining)}`;
  if (balance.used !== null && balance.limit !== null) {
    return `已用 ${formatVal(balance.used)} / ${formatVal(balance.limit)}`;
  }
  return "未知";
}

function formatOutcome(outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed"): string {
  if (outcome === "reset") return "重置券已兑换成功，限额已恢复。";
  if (outcome === "alreadyRedeemed") return "这张重置券此前已兑换过。";
  if (outcome === "nothingToReset") return "该账号当前没有需要重置的限额。";
  return "该账号没有可用的重置券。";
}

function formatIntervalLabel(seconds: number): string {
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

function formatRefreshModeBadge(mode: RefreshMode, intervalSeconds: number): string {
  if (mode === "manual") return "仅手动刷新";
  if (mode === "interval") return `${formatIntervalLabel(intervalSeconds)}自动刷新`;
  return "打开面板时刷新";
}

export function PoolDashboard({ theme, host, layout }: PluginScreenProps) {
  const colors = theme.colors;
  const toast = useToast();
  const fetchSnapshot = useRpc(readSnapshot);
  const fetchSources = useRpc(readSources);
  const redeemCredit = useRpc(consumeResetCredit);
  const queryClient = useQueryClient();

  const [filter, setFilter] = useState<SourceFilter>("all");
  const [selectedAccount, setSelectedAccount] = useState<PoolAccountReading | null>(null);
  const [confirmRedeem, setConfirmRedeem] = useState(false);

  const sourcesQuery = useQuery({
    queryKey: [host.id, "pool-usage", "sources"],
    queryFn: () => fetchSources({}),
  });

  const refreshMode: RefreshMode = sourcesQuery.data?.preferences.refreshMode ?? "on_open";
  const refreshIntervalSeconds = sourcesQuery.data?.preferences.refreshIntervalSeconds ?? 300;

  const queryKey = [host.id, "pool-usage", "snapshot"];
  const query = useQuery({
    queryKey,
    enabled: Boolean(sourcesQuery.data),
    queryFn: () =>
      fetchSnapshot(refreshMode === "manual" ? { cachedOnly: true } : { force: false }),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: refreshMode === "interval" ? 0 : Number.POSITIVE_INFINITY,
    refetchInterval: refreshMode === "interval" ? refreshIntervalSeconds * 1000 : false,
  });

  const refreshMutation = useMutation({
    mutationFn: () => fetchSnapshot({ force: true }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
      toast.show("已刷新全部号池配额", { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const redeemMutation = useMutation({
    mutationFn: (input: { hubId: string; accountId: string; creditId: string }) =>
      redeemCredit(input),
    onSuccess: (res) => {
      setConfirmRedeem(false);
      toast.show(
        res.warning ? `${formatOutcome(res.outcome)}（${res.warning}）` : formatOutcome(res.outcome),
        { variant: res.warning ? "warning" : "success" },
      );
      void refreshMutation.mutateAsync().catch(() => undefined);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const filteredPools = useMemo(() => {
    const pools = query.data?.pools ?? [];
    if (filter === "all") return pools;
    return pools
      .map((pool) => {
        const accounts = pool.accounts.filter((a) => a.sourceKind === filter);
        if (!accounts.length) return null;
        const windows = pool.windows
          .map((win) => {
            const segments = win.segments.filter((s) => s.sourceKind === filter);
            if (!segments.length) return null;
            const avgRemaining =
              Math.round((segments.reduce((s, x) => s + x.effectiveRemainingPct, 0) / segments.length) * 10) / 10;
            return {
              ...win,
              segments,
              totalAccounts: segments.length,
              activeAccounts: segments.filter((s) => s.effectiveRemainingPct > 0.05).length,
              pooledRemainingPct: avgRemaining,
              pooledUsedPct: Math.round((100 - avgRemaining) * 10) / 10,
            };
          })
          .filter((w): w is AggregatedWindow => w !== null);
        return {
          ...pool,
          accounts,
          accountCount: accounts.length,
          healthyCount: accounts.filter((a) => !a.error).length,
          errorCount: accounts.filter((a) => Boolean(a.error)).length,
          windows,
        };
      })
      .filter((p): p is ProviderPoolSummary => p !== null);
  }, [query.data, filter]);

  const accountLookup = useMemo(() => {
    const map = new Map<string, PoolAccountReading>();
    for (const pool of query.data?.pools ?? []) {
      for (const account of pool.accounts) map.set(account.key, account);
    }
    return map;
  }, [query.data]);

  const pad = layout.compact ? 12 : 20;

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: pad, gap: 16 }}>
        {/* Header */}
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <View style={{ flex: 1, minWidth: 200, gap: 3 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="Gauge" size={18} color={colors.accent} />
              <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>
                号池聚合配额
              </Text>
              {query.data ? (
                <Chip colors={colors} tone="accent" label={`${query.data.totalAccounts} 账号`} />
              ) : null}
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12.5 }}>
              {query.data?.fetched
                ? `最近刷新：${new Date(query.data.checkedAt).toLocaleTimeString()} · ${formatRefreshModeBadge(refreshMode, refreshIntervalSeconds)} · 同账号跨来源自动去重`
                : query.data && !query.data.fetched
                  ? `尚未拉取配额 · ${formatRefreshModeBadge(refreshMode, refreshIntervalSeconds)}`
                  : "正在汇总 Magpie、CLIProxyAPI 与 Sub2API 号池配额…"}
            </Text>
          </View>
          <ActionButton
            colors={colors}
            variant="primary"
            icon="RefreshCw"
            label={refreshMutation.isPending ? "刷新中…" : "立即刷新"}
            disabled={refreshMutation.isPending}
            onPress={() => refreshMutation.mutate()}
          />
        </View>

        {/* Source filter pills */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.id;
            return (
              <Pressable
                key={opt.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setFilter(opt.id)}
                style={{
                  paddingHorizontal: 11,
                  paddingVertical: 5,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: active ? colors.accent : colors.border,
                  backgroundColor: active ? tint(colors.accent, 0.15) : colors.surface1,
                }}
              >
                <Text
                  style={{
                    color: active ? colors.accent : colors.foregroundMuted,
                    fontSize: 12.5,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Source status strip */}
        {query.data && query.data.sources.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {query.data.sources.map((src) => (
              <SourceStatusChip key={`${src.kind}:${src.id}`} colors={colors} source={src} />
            ))}
          </View>
        ) : null}

        {/* Body */}
        {sourcesQuery.isPending || query.isPending ? (
          <View style={{ paddingVertical: 40 }}>
            <Loading />
          </View>
        ) : query.isError ? (
          <CardBox colors={colors} style={{ padding: 16, gap: 10 }}>
            <Text style={{ color: colors.statusDanger }}>{query.error.message}</Text>
            <ActionButton colors={colors} small label="重试" onPress={() => void query.refetch()} />
          </CardBox>
        ) : query.data && !query.data.fetched ? (
          <CardBox colors={colors} style={{ padding: 20, gap: 12 }}>
            <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>
              当前为仅手动刷新模式
            </Text>
            <Text style={{ color: colors.foregroundMuted, lineHeight: 20 }}>
              本次启动后尚未拉取号池配额。点击下方或右上角「立即刷新」手动获取最新数据；如需更改策略，可前往「设置 → 插件 → 号池聚合配额 → 号池来源配置」。
            </Text>
            <View style={{ flexDirection: "row" }}>
              <ActionButton
                colors={colors}
                variant="primary"
                small
                icon="RefreshCw"
                label={refreshMutation.isPending ? "刷新中…" : "立即刷新"}
                disabled={refreshMutation.isPending}
                onPress={() => refreshMutation.mutate()}
              />
            </View>
          </CardBox>
        ) : filteredPools.length === 0 ? (
          <CardBox colors={colors} style={{ padding: 20, gap: 10 }}>
            <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>
              暂无号池配额数据
            </Text>
            <Text style={{ color: colors.foregroundMuted, lineHeight: 20 }}>
              请在「设置 → 插件 → 号池聚合配额 → 号池来源配置」中开启本机 Magpie 网关，或添加 CLIProxyAPI Hub / Sub2API 站点。
            </Text>
          </CardBox>
        ) : (
          <View style={{ gap: 14 }}>
            {filteredPools.map((pool) => (
              <PoolCard
                key={pool.providerId}
                colors={colors}
                pool={pool}
                onSelectAccount={(key) => {
                  const found = accountLookup.get(key);
                  if (found) {
                    setConfirmRedeem(false);
                    setSelectedAccount(found);
                  }
                }}
              />
            ))}
          </View>
        )}
      </ScrollView>

      {/* Account detail modal */}
      <Modal
        title={selectedAccount ? `${selectedAccount.providerLabel} · ${selectedAccount.displayName}` : "账号明细"}
        open={selectedAccount !== null}
        onOpenChange={(open) => {
          if (!open && !redeemMutation.isPending) {
            setSelectedAccount(null);
            setConfirmRedeem(false);
          }
        }}
      >
        <Modal.Content>
          {selectedAccount ? (
            <View style={{ gap: 12 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Chip colors={colors} tone="accent" label={selectedAccount.sourceName} />
                {selectedAccount.planLabel ? (
                  <Chip colors={colors} label={selectedAccount.planLabel} />
                ) : null}
                {selectedAccount.stale ? (
                  <Chip colors={colors} tone="warning" label="离线缓存" />
                ) : null}
              </View>

              {selectedAccount.error ? (
                <AccountErrorBanner
                  colors={colors}
                  account={selectedAccount}
                  showRaw
                />
              ) : null}

              {selectedAccount.windows.map((win) => (
                <View
                  key={win.id}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    gap: 4,
                  }}
                >
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                    <Text style={{ color: colors.foreground, fontWeight: "600" }}>{win.label}</Text>
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>
                      剩余 {Math.round(win.remainingPct)}%
                    </Text>
                  </View>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                    已用 {Math.round(win.usedPct)}%
                    {win.resetsAt ? ` · 重置时间：${formatRelativeCountdown(win.resetsAt)}` : ""}
                  </Text>
                </View>
              ))}

              {selectedAccount.balances.map((bal) => (
                <View
                  key={bal.id}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    paddingVertical: 6,
                    borderTopWidth: 1,
                    borderTopColor: colors.border,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted }}>{bal.label}</Text>
                  <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                    {formatBalance(bal)}
                  </Text>
                </View>
              ))}

              {selectedAccount.lastServedAt ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                  最近一次通过网关响应：{new Date(selectedAccount.lastServedAt).toLocaleString()}
                </Text>
              ) : null}

              {selectedAccount.resetCredits && selectedAccount.resetCredits.availableCount > 0 ? (
                <CardBox colors={colors} style={{ padding: 12, gap: 8 }}>
                  <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                    可用重置券：{selectedAccount.resetCredits.availableCount} 张
                  </Text>
                  {selectedAccount.resetCredits.nextExpiresAt ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                      最早到期：{new Date(selectedAccount.resetCredits.nextExpiresAt).toLocaleString()}
                    </Text>
                  ) : null}
                  {selectedAccount.canRedeemResetCredit && selectedAccount.resetCredits.nextCreditId ? (
                    confirmRedeem ? (
                      <View style={{ gap: 8 }}>
                        <Text style={{ color: colors.statusWarning, fontSize: 12.5 }}>
                          确认立即消耗 1 张重置券并清除 Hub 冷却？此操作不可撤销。
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <ActionButton
                            colors={colors}
                            small
                            variant="danger"
                            label={redeemMutation.isPending ? "兑换中…" : "确认兑换"}
                            disabled={redeemMutation.isPending}
                            onPress={() =>
                              redeemMutation.mutate({
                                hubId: selectedAccount.sourceId,
                                accountId: selectedAccount.sourceAccountId,
                                creditId: selectedAccount.resetCredits!.nextCreditId!,
                              })
                            }
                          />
                          <ActionButton
                            colors={colors}
                            small
                            variant="ghost"
                            label="取消"
                            disabled={redeemMutation.isPending}
                            onPress={() => setConfirmRedeem(false)}
                          />
                        </View>
                      </View>
                    ) : (
                      <ActionButton
                        colors={colors}
                        small
                        variant="primary"
                        icon="RotateCcw"
                        label="兑换重置券（Use Reset）"
                        onPress={() => setConfirmRedeem(true)}
                      />
                    )
                  ) : null}
                </CardBox>
              ) : null}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}

function SourceStatusChip({ colors, source }: { colors: Colors; source: SourceStatus }) {
  const tone =
    source.status === "ok"
      ? "ok"
      : source.status === "cached"
        ? "warning"
        : source.status === "error"
          ? "danger"
          : "default";
  const color = toneColor(colors, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
      <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
        {source.name}
      </Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
        {source.status === "disabled"
          ? "已停用"
          : source.status === "error"
            ? source.message || "异常"
            : `${source.accountCount} 账号${source.status === "cached" ? "（缓存）" : ""}`}
      </Text>
    </View>
  );
}

function PoolCard({
  colors,
  pool,
  onSelectAccount,
}: {
  colors: Colors;
  pool: ProviderPoolSummary;
  onSelectAccount: (accountKey: string) => void;
}) {
  return (
    <CardBox colors={colors} style={{ padding: 14, gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 15.5, fontWeight: "700" }}>
          {pool.providerLabel}
        </Text>
        <Chip
          colors={colors}
          tone={pool.errorCount > 0 ? "warning" : "ok"}
          label={`${pool.healthyCount}/${pool.accountCount} 正常`}
        />
        {pool.totalResetCredits > 0 ? (
          <Chip colors={colors} tone="accent" label={`重置券 ${pool.totalResetCredits}`} />
        ) : null}
        <View style={{ flex: 1 }} />
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {pool.sources.join(" · ")}
        </Text>
      </View>

      {pool.windows.map((win) => (
        <WindowSection
          key={win.id}
          colors={colors}
          window={win}
          onSelectAccount={onSelectAccount}
        />
      ))}

      {pool.accounts.some((a) => Boolean(a.error)) ? (
        <View style={{ gap: 8 }}>
          {pool.accounts
            .filter((a) => Boolean(a.error))
            .map((account) => (
              <Pressable
                key={account.key}
                accessibilityRole="button"
                accessibilityLabel={`查看异常账号 ${account.displayName} 详情`}
                onPress={() => onSelectAccount(account.key)}
              >
                <AccountErrorBanner colors={colors} account={account} />
              </Pressable>
            ))}
        </View>
      ) : null}

      {pool.balances.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            gap: 10,
            paddingTop: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          {pool.balances.map((bal) => (
            <View key={bal.id} style={{ gap: 2 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>{bal.label}</Text>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {formatBalance(bal)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </CardBox>
  );
}

function AccountErrorBanner({
  colors,
  account,
  showRaw = false,
}: {
  colors: Colors;
  account: PoolAccountReading;
  showRaw?: boolean;
}) {
  const classified = classifyAccountError(account.error, {
    providerId: account.providerId,
    lastServedAt: account.lastServedAt,
  });
  if (!classified) return null;
  const accent = toneColor(colors, classified.tone);
  return (
    <View
      style={{
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: tint(accent, 0.35),
        backgroundColor: tint(accent, 0.08),
        gap: 5,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <Chip colors={colors} tone={classified.tone} label={classified.label} />
        <Text style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
          {account.displayName}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
          {account.sourceName}
        </Text>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
        {classified.summary}
      </Text>
      {showRaw && account.error ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 17 }}>
          原始信息：{account.error}
        </Text>
      ) : null}
    </View>
  );
}

function WindowSection({
  colors,
  window: win,
  onSelectAccount,
}: {
  colors: Colors;
  window: AggregatedWindow;
  onSelectAccount: (accountKey: string) => void;
}) {
  const mainColor = toneColor(colors, win.tone);
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 13.5, fontWeight: "600" }}>
          {win.label}
        </Text>
        <Text style={{ color: mainColor, fontSize: 14, fontWeight: "700" }}>
          剩余 {Math.round(win.pooledRemainingPct)}%
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {win.activeAccounts}/{win.totalAccounts} 账号可用
        </Text>
        {win.nextResetAt ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: "auto" }}>
            下次重置：{formatRelativeCountdown(win.nextResetAt)}
            {win.totalAccounts > 1 && win.nextResetGainPct && win.nextResetGainPct > 0
              ? `（总可用 +${Math.round(win.nextResetGainPct)}%）`
              : ""}
          </Text>
        ) : null}
      </View>

      {/* Segmented multi-account bar (T3 Code inspired) */}
      <View style={{ flexDirection: "row", gap: 4, height: 14 }}>
        {win.segments.map((seg) => (
          <SegmentBar
            key={seg.accountKey}
            colors={colors}
            segment={seg}
            onPress={() => onSelectAccount(seg.accountKey)}
          />
        ))}
      </View>

      {/* Account pills below the bar */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {win.segments.map((seg, idx) => {
          const c = seg.blockedByWeekly ? colors.statusDanger : toneColor(colors, seg.tone);
          return (
            <Pressable
              key={seg.accountKey}
              accessibilityRole="button"
              accessibilityLabel={`查看账号 ${seg.displayName} 配额详情`}
              onPress={() => onSelectAccount(seg.accountKey)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? tint(colors.accent, 0.1) : colors.surface0,
              })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>#{idx + 1}</Text>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, maxWidth: 140 }}>
                {seg.displayName}
              </Text>
              <Text style={{ color: c, fontSize: 11.5, fontWeight: "600" }}>
                {seg.blockedByWeekly ? "周耗尽" : `${Math.round(seg.effectiveRemainingPct)}%`}
              </Text>
              {seg.resetCreditCount > 0 ? (
                <Text style={{ color: colors.accent, fontSize: 11 }}>券×{seg.resetCreditCount}</Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function SegmentBar({
  colors,
  segment,
  onPress,
}: {
  colors: Colors;
  segment: WindowSegment;
  onPress: () => void;
}) {
  const fillColor = segment.blockedByWeekly
    ? tint(colors.statusDanger, 0.25)
    : toneColor(colors, segment.tone);
  const pct = Math.max(0, Math.min(100, segment.effectiveRemainingPct));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${segment.displayName} 剩余 ${Math.round(pct)}%`}
      onPress={onPress}
      style={{
        flex: 1,
        height: 14,
        borderRadius: 4,
        overflow: "hidden",
        backgroundColor: colors.surface2,
        borderWidth: 1,
        borderColor: colors.border,
        flexDirection: "row",
      }}
    >
      <View
        style={{
          width: `${pct}%`,
          height: "100%",
          backgroundColor: fillColor,
        }}
      />
    </Pressable>
  );
}
