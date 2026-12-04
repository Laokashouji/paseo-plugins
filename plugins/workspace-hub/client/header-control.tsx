import {
  useRpc,
  useSubscription,
  type PluginButtonContentProps,
  type PluginButtonIconProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  attachWorkspaceRpc,
  commitWorkspaceRpc,
  getHubSnapshotRpc,
  integrateBranchRpc,
  openOrCreateCoordinatorRpc,
  watchHubSubscription,
} from "../shared/rpc";
import type { HubSnapshot } from "../shared/schema";
import {
  activeHeaderButtons,
  dotColorForTrack,
  getLatestHubNavigation,
  syncHeaderLabelsFromSnapshot,
  toneColorForReadiness,
} from "./shared-ui";

export const HUB_PANEL_ID = "hub-overview";

function HubHeaderPopover({
  workspaceId,
  theme,
  close,
  openHubPanel,
}: PluginButtonContentProps & { openHubPanel: (targetWorkspaceId: string) => void }) {
  const toast = useToast();
  const fetchSnapshot = useRpc(getHubSnapshotRpc);
  const commitWorkspace = useRpc(commitWorkspaceRpc);
  const integrateBranch = useRpc(integrateBranchRpc);
  const attachWorkspace = useRpc(attachWorkspaceRpc);
  const openCoordinator = useRpc(openOrCreateCoordinatorRpc);

  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const handleEvent = useCallback((next: HubSnapshot) => {
    setSnapshot(next);
    syncHeaderLabelsFromSnapshot(next);
  }, []);
  useSubscription(watchHubSubscription, { workspaceId }, handleEvent);

  useEffect(() => {
    let active = true;
    void fetchSnapshot({ workspaceId })
      .then((next) => {
        if (active) handleEvent(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workspaceId, fetchSnapshot, handleEvent]);

  const styles = useMemo(
    () => ({
      root: { minWidth: 320, maxWidth: 420, gap: 10 },
      head: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingBottom: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      row: {
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 6,
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      btnSm: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      btnSmAccent: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      foot: {
        paddingTop: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      dot: { width: 7, height: 7, borderRadius: 4 },
    }),
    [theme],
  );

  if (!snapshot) {
    return (
      <View style={[styles.root, { paddingVertical: 12 }]}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>正在读取主线状态…</Text>
      </View>
    );
  }

  const nav = getLatestHubNavigation();

  return (
    <View style={styles.root}>
      <View style={styles.head}>
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13, flex: 1 }}
        >
          {snapshot.title}
        </Text>
        {snapshot.integrationBranch ? (
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 99,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
              → {snapshot.integrationBranch}
            </Text>
          </View>
        ) : null}
      </View>

      <ScrollView style={{ maxHeight: 300 }}>
        <View style={{ gap: 2 }}>
          {snapshot.tracks.map((track) => {
            const canCommit =
              (track.inRootWorktree && snapshot.rootDirtyFiles.length > 0) ||
              track.readiness === "dirty_worktree" ||
              track.readiness === "dirty_and_conflict";
            const canMerge = !track.inRootWorktree && track.readiness === "ready";

            return (
              <Pressable
                key={track.agentId}
                style={styles.row}
                onPress={() => {
                  close();
                  if (!track.agentId.startsWith("ws:") && nav) {
                    nav.openAgent({ agentId: track.agentId });
                  } else {
                    openHubPanel(snapshot.rootWorkspaceId);
                  }
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View style={[styles.dot, { backgroundColor: dotColorForTrack(track, theme) }]} />
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500", flex: 1 }}
                    >
                      {track.title}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={{ paddingLeft: 13, fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {track.branch ?? "-"} ·{" "}
                    <Text style={{ color: toneColorForReadiness(track.readiness, theme) }}>
                      {track.readinessLabel}
                    </Text>
                  </Text>
                </View>

                {canMerge ? (
                  <Pressable
                    disabled={busy}
                    style={styles.btnSmAccent}
                    onPress={() => {
                      setBusy(true);
                      void integrateBranch({
                        rootWorkspaceId: snapshot.rootWorkspaceId,
                        sourceWorkspaceId: track.workspaceId,
                      })
                        .then((res) => {
                          handleEvent(res.snapshot);
                          toast.show(res.message, { variant: res.ok ? "success" : "warning" });
                        })
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    <Text style={{ color: theme.colors.accentForeground, fontSize: 11.5, fontWeight: "500" }}>
                      汇合
                    </Text>
                  </Pressable>
                ) : canCommit ? (
                  <Pressable
                    disabled={busy}
                    style={styles.btnSm}
                    onPress={() => {
                      setBusy(true);
                      void commitWorkspace({
                        rootWorkspaceId: snapshot.rootWorkspaceId,
                        targetWorkspaceId: track.workspaceId,
                      })
                        .then((res) => {
                          handleEvent(res.snapshot);
                          toast.show(res.message, { variant: res.ok ? "success" : "warning" });
                        })
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>提交</Text>
                  </Pressable>
                ) : null}
              </Pressable>
            );
          })}

          {snapshot.orphanCandidates.slice(0, 2).map((cand) => (
            <View
              key={cand.id}
              style={[
                styles.row,
                {
                  marginTop: 4,
                  borderWidth: 1,
                  borderStyle: "dashed",
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  游离：{cand.title}
                </Text>
                <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {cand.branch ?? "-"}
                </Text>
              </View>
              <Pressable
                disabled={busy}
                style={styles.btnSm}
                onPress={() => {
                  setBusy(true);
                  void attachWorkspace({
                    rootWorkspaceId: snapshot.rootWorkspaceId,
                    targetWorkspaceId: cand.id,
                  })
                    .then((next) => {
                      handleEvent(next);
                      toast.show(`已归入「${cand.title}」`, { variant: "success" });
                    })
                    .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                    .finally(() => setBusy(false));
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 11.5 }}>归入</Text>
              </Pressable>
            </View>
          ))}
        </View>
      </ScrollView>

      <View style={styles.foot}>
        <Pressable
          onPress={() => {
            close();
            openHubPanel(snapshot.rootWorkspaceId);
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>打开主线总览 Tab</Text>
        </Pressable>
        <Pressable
          disabled={busy}
          onPress={() => {
            setBusy(true);
            void openCoordinator({ workspaceId: snapshot.rootWorkspaceId })
              .then((res) => {
                close();
                if (nav) {
                  nav.openAgent({ agentId: res.agentId });
                } else {
                  openHubPanel(snapshot.rootWorkspaceId);
                  toast.show("统筹对话已就绪，请在主线总览中一键进入", { variant: "info" });
                }
              })
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              .finally(() => setBusy(false));
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
            {snapshot.coordinatorAgentId ? "切到主线统筹 →" : "新建统筹对话 →"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

// 为每个非后台 Workspace 挂载右上角「主线」下拉抽屉按钮（按需懒加载，不批量扫全部 workspace 跑 git）
export function contributeHeaderControls(client: PluginClientContext): () => void {
  let disposed = false;
  let releaseSubscription: (() => void) | null = null;

  const openHubPanel = (targetWorkspaceId: string) => {
    client.openPanel(HUB_PANEL_ID, { workspaceId: targetWorkspaceId, location: "workspace" });
  };

  function HubIcon({ size, color }: PluginButtonIconProps) {
    return <Icon name="GitBranch" size={size} color={color} />;
  }

  function PopoverContent(props: PluginButtonContentProps) {
    return <HubHeaderPopover {...props} openHubPanel={openHubPanel} />;
  }

  const ensureHeaderButton = (workspaceId: string) => {
    if (disposed || activeHeaderButtons.has(workspaceId)) return;
    const reg = client.addHeaderButton({
      id: "hub-menu",
      workspaceId,
      button: {
        title: "主线总览与支线切换",
        icon: HubIcon,
        label: "主线",
        behavior: {
          kind: "popover",
          Content: PopoverContent,
        },
      },
    });
    activeHeaderButtons.set(workspaceId, reg);
  };

  const syncWorkspaces = (entries: ReadonlyArray<{ id: string; background?: boolean }>) => {
    if (disposed) return;
    const activeIds = new Set<string>();
    for (const ws of entries) {
      if (ws.background) continue;
      activeIds.add(ws.id);
      ensureHeaderButton(ws.id);
    }
    for (const [id, reg] of activeHeaderButtons) {
      if (!activeIds.has(id)) {
        reg.remove();
        activeHeaderButtons.delete(id);
      }
    }
  };

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then((result) => {
      if (disposed) {
        void result.subscription.release();
        return;
      }
      syncWorkspaces(result.entries);
      const off = client.paseo.workspaces.subscribe((update) => {
        if (disposed) return;
        if (update.kind === "upsert" && update.workspace && !update.workspace.background) {
          ensureHeaderButton(update.workspace.id);
        } else if (update.kind === "remove") {
          const existing = activeHeaderButtons.get(update.id);
          if (existing) {
            existing.remove();
            activeHeaderButtons.delete(update.id);
          }
        }
      });
      releaseSubscription = () => {
        off();
        void result.subscription.release();
      };
    })
    .catch(() => {});

  return () => {
    disposed = true;
    releaseSubscription?.();
    for (const reg of activeHeaderButtons.values()) {
      reg.remove();
    }
    activeHeaderButtons.clear();
  };
}
