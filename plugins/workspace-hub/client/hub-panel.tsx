import {
  useRpc,
  useSubscription,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  addSharedNoteRpc,
  attachWorkspaceRpc,
  commitWorkspaceRpc,
  detachWorkspaceRpc,
  dispatchTrackRpc,
  getHubSnapshotRpc,
  integrateBranchRpc,
  openOrCreateCoordinatorRpc,
  removeSharedNoteRpc,
  updateBriefRpc,
  watchHubSubscription,
} from "../shared/rpc";
import type { HubSnapshot, HubTrackItem } from "../shared/schema";
import {
  dotColorForTrack,
  setLatestHubNavigation,
  syncHeaderLabelsFromSnapshot,
  toneColorForReadiness,
} from "./shared-ui";

function resolvePrimaryAction(track: HubTrackItem, snap: HubSnapshot): {
  kind: "commit" | "integrate" | "coordinator_conflict" | null;
  label: string | null;
  accent?: boolean;
} {
  if (track.inRootWorktree) {
    if (snap.rootDirtyFiles.length > 0) {
      return { kind: "commit", label: "提交主工作区" };
    }
    return { kind: null, label: null };
  }
  if (track.readiness === "dirty_worktree" || track.readiness === "dirty_and_conflict") {
    return { kind: "commit", label: "提交改动" };
  }
  if (track.readiness === "conflict") {
    return { kind: "coordinator_conflict", label: "去统筹解冲突" };
  }
  if (track.readiness === "ready" || track.readiness === "blocked_by_root_dirty") {
    return { kind: "integrate", label: "汇合到主线", accent: track.readiness === "ready" };
  }
  return { kind: null, label: null };
}

export function HubPanel({ workspaceId, theme, layout, navigation }: PluginWorkspacePanelProps) {
  const toast = useToast();
  const fetchSnapshot = useRpc(getHubSnapshotRpc);
  const updateBrief = useRpc(updateBriefRpc);
  const addNote = useRpc(addSharedNoteRpc);
  const removeNote = useRpc(removeSharedNoteRpc);
  const attachWorkspace = useRpc(attachWorkspaceRpc);
  const detachWorkspace = useRpc(detachWorkspaceRpc);
  const commitWorkspace = useRpc(commitWorkspaceRpc);
  const integrateBranch = useRpc(integrateBranchRpc);
  const dispatchTrack = useRpc(dispatchTrackRpc);
  const openCoordinator = useRpc(openOrCreateCoordinatorRpc);

  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [editingBranch, setEditingBranch] = useState(false);
  const [branchDraft, setBranchDraft] = useState("");

  const [overlapOpen, setOverlapOpen] = useState(false);
  const [expandedConflictAgentId, setExpandedConflictAgentId] = useState<string | null>(null);

  const [addingNote, setAddingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");

  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [newTrackTitle, setNewTrackTitle] = useState("");
  const [newTrackBranch, setNewTrackBranch] = useState("");
  const [newTrackPrompt, setNewTrackPrompt] = useState("");

  useEffect(() => {
    setLatestHubNavigation(navigation);
  }, [navigation]);

  const handleSnapshot = useCallback((next: HubSnapshot) => {
    setSnapshot(next);
    setError(null);
    syncHeaderLabelsFromSnapshot(next);
  }, []);

  useSubscription(watchHubSubscription, { workspaceId }, handleSnapshot);

  // 首次挂载立即拉取一次兜底，避免等待订阅握手造成白屏
  useEffect(() => {
    let active = true;
    void fetchSnapshot({ workspaceId })
      .then((next) => {
        if (active) handleSnapshot(next);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [workspaceId, fetchSnapshot, handleSnapshot]);

  const runAction = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      if (busyKey) return;
      setBusyKey(key);
      try {
        await fn();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, toast],
  );

  const styles = useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      scrollContent: {
        paddingHorizontal: layout.compact ? 16 : 32,
        paddingVertical: layout.compact ? 18 : 28,
        alignItems: "center" as const,
      },
      container: { width: "100%" as const, maxWidth: 860, gap: 20 },
      headerRow: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        justifyContent: "space-between" as const,
        alignItems: layout.compact ? ("stretch" as const) : ("flex-start" as const),
        gap: 12,
      },
      title: { color: theme.colors.foreground, fontSize: 18, fontWeight: "600" as const },
      goalText: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 },
      headerActions: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const },
      btn: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      btnAccent: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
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
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      btnText: { color: theme.colors.foreground, fontSize: 12, fontWeight: "500" as const },
      btnAccentText: { color: theme.colors.accentForeground, fontSize: 12, fontWeight: "500" as const },
      stripBox: {
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      stripRow: {
        paddingHorizontal: 14,
        paddingVertical: 10,
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 10,
      },
      overlapBar: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
      },
      overlapDetail: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 6,
      },
      table: {
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      tableHead: {
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 12,
      },
      thText: { color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500" as const },
      rowWrap: { borderBottomWidth: 1, borderBottomColor: theme.colors.border },
      row: {
        paddingHorizontal: 14,
        paddingVertical: 11,
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        alignItems: layout.compact ? ("stretch" as const) : ("center" as const),
        gap: layout.compact ? 8 : 12,
      },
      conflictDrawer: {
        paddingHorizontal: 20,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 4,
      },
      pill: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 99,
        backgroundColor: theme.colors.surface2,
      },
      orphanBox: {
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderStyle: "dashed" as const,
        borderColor: theme.colors.border,
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 10,
        flexWrap: "wrap" as const,
      },
      input: {
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 7,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      secHead: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        marginBottom: 8,
      },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      mono: { fontFamily: "monospace", fontSize: 11.5, color: theme.colors.foreground },
      dot: { width: 7, height: 7, borderRadius: 4 },
    }),
    [theme, layout.compact],
  );

  if (error && !snapshot) {
    return (
      <View style={[styles.root, { justifyContent: "center", alignItems: "center", padding: 24, gap: 10 }]}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{error}</Text>
        <Pressable
          style={styles.btn}
          onPress={() =>
            void runAction("retry", async () => {
              const next = await fetchSnapshot({ workspaceId });
              handleSnapshot(next);
            })
          }
        >
          <Text style={styles.btnText}>重试</Text>
        </Pressable>
      </View>
    );
  }

  if (!snapshot) {
    return (
      <View style={styles.root}>
        <Loading />
      </View>
    );
  }

  const handleOpenTrack = (track: HubTrackItem) => {
    if (track.agentId.startsWith("ws:")) {
      navigation?.openWorkspace({ workspaceId: track.workspaceId });
      return;
    }
    navigation?.openAgent({ agentId: track.agentId });
  };

  const handlePrimaryAction = (track: HubTrackItem) => {
    const action = resolvePrimaryAction(track, snapshot);
    if (!action.kind) return;

    if (action.kind === "commit") {
      void runAction(`commit:${track.workspaceId}`, async () => {
        const res = await commitWorkspace({
          rootWorkspaceId: snapshot.rootWorkspaceId,
          targetWorkspaceId: track.workspaceId,
        });
        setSnapshot(res.snapshot);
        toast.show(res.message, { variant: res.ok ? "success" : "warning" });
      });
      return;
    }

    if (action.kind === "integrate") {
      void runAction(`integrate:${track.workspaceId}`, async () => {
        const res = await integrateBranch({
          rootWorkspaceId: snapshot.rootWorkspaceId,
          sourceWorkspaceId: track.workspaceId,
          archiveAfterMerge: false,
        });
        setSnapshot(res.snapshot);
        toast.show(res.message, { variant: res.ok ? "success" : "warning" });
      });
      return;
    }

    if (action.kind === "coordinator_conflict") {
      void runAction(`coord:${track.workspaceId}`, async () => {
        const prompt = `分支 ${track.branch ?? track.workspaceTitle} 与目标集成分支 ${snapshot.integrationBranch ?? "主线"} 存在 ${track.conflictFiles.length} 个 merge-tree 冲突文件（${track.conflictFiles.slice(0, 5).join("、")}）。请先调用 hub_get_context() 核对各支线约定，然后给出冲突解决与汇合方案。`;
        const res = await openCoordinator({
          workspaceId: snapshot.rootWorkspaceId,
          initialPrompt: prompt,
        });
        setSnapshot(res.snapshot);
        navigation?.openAgent({ agentId: res.agentId });
      });
    }
  };

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.container}>
          {/* 1. 顶部标题、一句话目标与仅有的 2 个主操作 */}
          <View style={styles.headerRow}>
            <View style={{ flex: 1, gap: 6 }}>
              <Text style={styles.title}>{snapshot.title}</Text>
              {editingGoal ? (
                <View style={{ gap: 6 }}>
                  <TextInput
                    value={goalDraft}
                    onChangeText={setGoalDraft}
                    placeholder="用一句话写清这条主线的目标与验收方向…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    multiline
                    style={styles.input}
                  />
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <Pressable
                      style={styles.btnSmAccent}
                      onPress={() =>
                        void runAction("save-goal", async () => {
                          const next = await updateBrief({
                            workspaceId: snapshot.rootWorkspaceId,
                            goal: goalDraft,
                          });
                          setSnapshot(next);
                          setEditingGoal(false);
                          toast.show("主线目标已更新", { variant: "success" });
                        })
                      }
                    >
                      <Text style={styles.btnAccentText}>保存</Text>
                    </Pressable>
                    <Pressable style={styles.btnSm} onPress={() => setEditingGoal(false)}>
                      <Text style={styles.btnText}>取消</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Pressable
                  onPress={() => {
                    setGoalDraft(snapshot.goal);
                    setEditingGoal(true);
                  }}
                >
                  <Text style={styles.goalText}>
                    {snapshot.goal.trim() || "点击补充一句话主线目标（所有支线对话可通过 hub_get_context 看到）"}
                  </Text>
                </Pressable>
              )}
            </View>

            <View style={styles.headerActions}>
              <Pressable
                style={styles.btn}
                accessibilityLabel="刷新 Git 与主线状态"
                onPress={() =>
                  void runAction("refresh", async () => {
                    const next = await fetchSnapshot({ workspaceId });
                    setSnapshot(next);
                    toast.show("已刷新最新 Git 与汇合状态", { variant: "info" });
                  })
                }
              >
                <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
              <Pressable
                style={styles.btn}
                onPress={() => {
                  setNewTrackTitle("");
                  setNewTrackBranch("feat/");
                  setNewTrackPrompt("");
                  setDispatchOpen(true);
                }}
              >
                <Icon name="GitBranchPlus" size={13} color={theme.colors.foreground} />
                <Text style={styles.btnText}>新子分支</Text>
              </Pressable>
              <Pressable
                style={styles.btnAccent}
                onPress={() =>
                  void runAction("open-coordinator", async () => {
                    const res = await openCoordinator({ workspaceId: snapshot.rootWorkspaceId });
                    setSnapshot(res.snapshot);
                    navigation?.openAgent({ agentId: res.agentId });
                    if (res.created) {
                      toast.show("已创建并打开主线统筹对话", { variant: "success" });
                    }
                  })
                }
              >
                <Icon name="Compass" size={13} color={theme.colors.accentForeground} />
                <Text style={styles.btnAccentText}>
                  {snapshot.coordinatorAgentId ? "打开统筹对话" : "新建统筹对话"}
                </Text>
              </Pressable>
            </View>
          </View>

          {/* 2. 目标集成分支健康条 + 可折叠公共文件重叠提醒 */}
          <View style={styles.stripBox}>
            <View style={styles.stripRow}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Text style={styles.muted}>目标集成分支</Text>
                {editingBranch ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <TextInput
                      value={branchDraft}
                      onChangeText={setBranchDraft}
                      placeholder="例如 feat/e2e-improvement"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[styles.input, { minWidth: 200, paddingVertical: 3, fontSize: 12 }]}
                    />
                    <Pressable
                      style={styles.btnSmAccent}
                      onPress={() =>
                        void runAction("save-branch", async () => {
                          const next = await updateBrief({
                            workspaceId: snapshot.rootWorkspaceId,
                            integrationBranch: branchDraft.trim() || null,
                          });
                          setSnapshot(next);
                          setEditingBranch(false);
                        })
                      }
                    >
                      <Text style={styles.btnAccentText}>保存</Text>
                    </Pressable>
                    <Pressable style={styles.btnSm} onPress={() => setEditingBranch(false)}>
                      <Text style={styles.btnText}>取消</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    onPress={() => {
                      setBranchDraft(snapshot.integrationBranch ?? "");
                      setEditingBranch(true);
                    }}
                  >
                    <Text style={styles.mono}>{snapshot.integrationBranch ?? "（点击设置）"}</Text>
                  </Pressable>
                )}

                <View style={styles.pill}>
                  <Text
                    style={{
                      fontSize: 11,
                      color:
                        snapshot.rootDirtyFiles.length > 0
                          ? theme.colors.statusWarning
                          : theme.colors.statusSuccess,
                    }}
                  >
                    {snapshot.rootDirtyFiles.length > 0
                      ? `主工作区 ${snapshot.rootDirtyFiles.length} 个未提交改动`
                      : "主工作区干净，可接收汇合"}
                  </Text>
                </View>
              </View>

              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "500",
                  color:
                    snapshot.summary.conflictBranchCount > 0
                      ? theme.colors.statusDanger
                      : theme.colors.statusSuccess,
                }}
              >
                {snapshot.summary.conflictBranchCount > 0
                  ? `${snapshot.summary.conflictBranchCount} 个分支存在 merge-tree 冲突`
                  : "全部子分支无冲突"}
              </Text>
            </View>

            {snapshot.overlaps.length > 0 ? (
              <>
                <Pressable style={styles.overlapBar} onPress={() => setOverlapOpen((v) => !v)}>
                  <Text style={{ fontSize: 11.5, color: theme.colors.statusWarning }}>
                    注意：{snapshot.overlaps.length} 个公共文件正在被多个工作区同时改动
                  </Text>
                  <Text style={{ fontSize: 11.5, color: theme.colors.statusWarning }}>
                    {overlapOpen ? "收起 ▴" : "查看文件 ▾"}
                  </Text>
                </Pressable>
                {overlapOpen ? (
                  <View style={styles.overlapDetail}>
                    {snapshot.overlaps.map((ov) => (
                      <View
                        key={ov.file}
                        style={{
                          flexDirection: "row",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <Text style={styles.mono}>{ov.file}</Text>
                        <Text style={styles.muted}>
                          {ov.workspaces.map((w) => w.branch ?? w.title).join(" · ")}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </>
            ) : null}
          </View>

          {/* 3. 干净 4 列表格：工作/对话 · 分支与汇合状态 · 当前进展 · 操作 */}
          <View style={styles.table}>
            {!layout.compact ? (
              <View style={styles.tableHead}>
                <Text style={[styles.thText, { flex: 1.35 }]}>工作 / 对话</Text>
                <Text style={[styles.thText, { flex: 1.15 }]}>分支与汇合状态</Text>
                <Text style={[styles.thText, { flex: 1.35 }]}>当前进展</Text>
                <Text style={[styles.thText, { width: 108, textAlign: "right" }]}>操作</Text>
              </View>
            ) : null}

            {snapshot.tracks.length === 0 ? (
              <View style={{ padding: 20 }}>
                <Text style={styles.muted}>当前主线下还没有活跃支线对话，点右上角「新子分支」或直接开始对话即可自动纳入。</Text>
              </View>
            ) : (
              snapshot.tracks.map((track, idx) => {
                const action = resolvePrimaryAction(track, snapshot);
                const hasConflicts = track.conflictFiles.length > 0;
                const expanded = expandedConflictAgentId === track.agentId;
                const isLast = idx === snapshot.tracks.length - 1;
                const ws = snapshot.workspaces.find((w) => w.id === track.workspaceId);

                return (
                  <View key={track.agentId} style={isLast ? undefined : styles.rowWrap}>
                    <Pressable style={styles.row} onPress={() => handleOpenTrack(track)}>
                      {/* Col 1: 工作 / 对话 */}
                      <View style={{ flex: layout.compact ? undefined : 1.35, gap: 3 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                          <View style={[styles.dot, { backgroundColor: dotColorForTrack(track, theme) }]} />
                          <Text
                            numberOfLines={1}
                            style={{ color: theme.colors.foreground, fontWeight: "500", fontSize: 13, flex: 1 }}
                          >
                            {track.title}
                          </Text>
                        </View>
                        <Text style={[styles.muted, { paddingLeft: 14, fontSize: 11 }]}>
                          {track.inRootWorktree ? "主工作区" : `子 worktree · ${track.workspaceTitle}`}
                        </Text>
                      </View>

                      {/* Col 2: 分支与汇合状态 */}
                      <View style={{ flex: layout.compact ? undefined : 1.15, gap: 3 }}>
                        <Text numberOfLines={1} style={styles.mono}>
                          {track.branch ?? "-"}
                        </Text>
                        {hasConflicts ? (
                          <Pressable
                            onPress={() =>
                              setExpandedConflictAgentId((prev) =>
                                prev === track.agentId ? null : track.agentId,
                              )
                            }
                          >
                            <Text style={{ fontSize: 11.5, fontWeight: "500", color: theme.colors.statusDanger }}>
                              {track.readinessLabel} {expanded ? "▴" : "▾"}
                            </Text>
                          </Pressable>
                        ) : (
                          <Text
                            style={{
                              fontSize: 11.5,
                              fontWeight: "500",
                              color: toneColorForReadiness(track.readiness, theme),
                            }}
                          >
                            {track.readinessLabel}
                          </Text>
                        )}
                      </View>

                      {/* Col 3: 当前进展 */}
                      <View style={{ flex: layout.compact ? undefined : 1.35, gap: 3 }}>
                        <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          {track.summary}
                        </Text>
                      </View>

                      {/* Col 4: 单个安静主动作 */}
                      <View
                        style={{
                          width: layout.compact ? undefined : 108,
                          alignItems: layout.compact ? "flex-start" : "flex-end",
                          flexDirection: "row",
                          justifyContent: layout.compact ? "flex-start" : "flex-end",
                          gap: 6,
                        }}
                      >
                        {action.kind ? (
                          <Pressable
                            disabled={busyKey !== null}
                            style={action.accent ? styles.btnSmAccent : styles.btnSm}
                            onPress={() => handlePrimaryAction(track)}
                          >
                            <Text style={action.accent ? styles.btnAccentText : styles.btnText}>
                              {action.label}
                            </Text>
                          </Pressable>
                        ) : (
                          <Text style={[styles.muted, { fontSize: 11.5 }]}>进入对话</Text>
                        )}
                        {ws && !ws.isRoot && ws.membership === "attached" ? (
                          <Pressable
                            accessibilityLabel="移出主线"
                            onPress={() =>
                              void runAction(`detach:${ws.id}`, async () => {
                                const next = await detachWorkspace({
                                  rootWorkspaceId: snapshot.rootWorkspaceId,
                                  targetWorkspaceId: ws.id,
                                });
                                setSnapshot(next);
                                toast.show(`已将「${ws.title}」移出主线`, { variant: "info" });
                              })
                            }
                          >
                            <Icon name="Unlink" size={13} color={theme.colors.foregroundMuted} />
                          </Pressable>
                        ) : null}
                      </View>
                    </Pressable>

                    {hasConflicts && expanded ? (
                      <View style={styles.conflictDrawer}>
                        <Text style={[styles.muted, { fontSize: 11 }]}>
                          git merge-tree 真实冲突文件（{track.conflictFiles.length} 个）：
                        </Text>
                        {track.conflictFiles.slice(0, 12).map((file) => (
                          <Text key={file} style={[styles.mono, { color: theme.colors.statusDanger }]}>
                            • {file}
                          </Text>
                        ))}
                        {track.conflictFiles.length > 12 ? (
                          <Text style={styles.muted}>… 以及其余 {track.conflictFiles.length - 12} 个文件</Text>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>

          {/* 4. 游离相关 Workspace 发现（可一键归入当前主线） */}
          {snapshot.orphanCandidates.length > 0 ? (
            <View style={{ gap: 8 }}>
              <View style={styles.secHead}>
                <Text style={styles.muted}>同项目下的其他游离分支（可归入本主线统一管理）</Text>
              </View>
              {snapshot.orphanCandidates.map((cand) => (
                <View key={cand.id} style={styles.orphanBox}>
                  <View style={{ flex: 1, minWidth: 200, gap: 2 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "500" }}>
                      {cand.title}
                    </Text>
                    <Text style={styles.muted}>
                      {cand.branch ?? "未知分支"}
                      {cand.parentWorkspaceTitle ? ` · 当前挂靠：${cand.parentWorkspaceTitle}` : ""}
                      {cand.dirtyCount > 0 ? ` · ${cand.dirtyCount} 未提交` : ""}
                      {cand.aheadOfIntegration > 0 ? ` · 领先 ${cand.aheadOfIntegration}` : ""}
                      {cand.conflictCount > 0 ? ` · ${cand.conflictCount} 冲突` : ""}
                    </Text>
                  </View>
                  <Pressable
                    disabled={busyKey !== null}
                    style={styles.btnSm}
                    onPress={() =>
                      void runAction(`attach:${cand.id}`, async () => {
                        const next = await attachWorkspace({
                          rootWorkspaceId: snapshot.rootWorkspaceId,
                          targetWorkspaceId: cand.id,
                        });
                        setSnapshot(next);
                        toast.show(`已归入「${cand.title}」`, { variant: "success" });
                      })
                    }
                  >
                    <Text style={styles.btnText}>归入本主线</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}

          {/* 5. 共享备忘（极简行内添加） */}
          <View>
            <View style={styles.secHead}>
              <Text style={styles.muted}>共享备忘（对本主线所有对话可见）</Text>
              <Pressable onPress={() => setAddingNote((v) => !v)}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {addingNote ? "取消" : "+ 记录一条"}
                </Text>
              </Pressable>
            </View>

            <View style={{ gap: 6 }}>
              {snapshot.sharedNotes.length === 0 && !addingNote ? (
                <Text style={[styles.muted, { fontSize: 12 }]}>暂无共享备忘。</Text>
              ) : null}
              {snapshot.sharedNotes.map((note) => (
                <View
                  key={note.id}
                  style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5, flex: 1 }}>
                    • [{note.author}] {note.text}
                  </Text>
                  <Pressable
                    accessibilityLabel="删除备忘"
                    onPress={() =>
                      void runAction(`del-note:${note.id}`, async () => {
                        const next = await removeNote({
                          workspaceId: snapshot.rootWorkspaceId,
                          noteId: note.id,
                        });
                        setSnapshot(next);
                      })
                    }
                  >
                    <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                  </Pressable>
                </View>
              ))}

              {addingNote ? (
                <View style={{ flexDirection: "row", gap: 8, marginTop: 4 }}>
                  <TextInput
                    value={noteDraft}
                    onChangeText={setNoteDraft}
                    placeholder="输入一条给各支线共享的约定或结论…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[styles.input, { flex: 1 }]}
                  />
                  <Pressable
                    style={styles.btnAccent}
                    onPress={() => {
                      if (!noteDraft.trim()) return;
                      void runAction("add-note", async () => {
                        const next = await addNote({
                          workspaceId: snapshot.rootWorkspaceId,
                          text: noteDraft.trim(),
                        });
                        setSnapshot(next);
                        setNoteDraft("");
                        setAddingNote(false);
                      });
                    }}
                  >
                    <Text style={styles.btnAccentText}>保存</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          </View>
        </View>
      </ScrollView>

      {/* 派发独立子分支弹窗 */}
      <Modal open={dispatchOpen} onOpenChange={setDispatchOpen} title="从主线切出独立子分支">
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <Text style={styles.muted}>
              基于目标集成分支 {snapshot.integrationBranch ?? "当前分支"} 创建独立短命子 worktree 与对话，完成后可直接汇合回主线。
            </Text>
            <View style={{ gap: 4 }}>
              <Text style={styles.muted}>支线名称</Text>
              <TextInput
                value={newTrackTitle}
                onChangeText={setNewTrackTitle}
                placeholder="例如：Android 云真机并行分片"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={styles.input}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={styles.muted}>短命子分支名</Text>
              <TextInput
                value={newTrackBranch}
                onChangeText={setNewTrackBranch}
                placeholder="例如：feat/e2e-android-shard"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={styles.input}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={styles.muted}>给新对话的任务说明（可选）</Text>
              <TextInput
                value={newTrackPrompt}
                onChangeText={setNewTrackPrompt}
                placeholder="留空将自动注入主线目标与 hub_get_context 指引"
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                style={[styles.input, { minHeight: 68 }]}
              />
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <Pressable style={styles.btn} onPress={() => setDispatchOpen(false)}>
                <Text style={styles.btnText}>取消</Text>
              </Pressable>
              <Pressable
                disabled={busyKey !== null}
                style={styles.btnAccent}
                onPress={() => {
                  if (!newTrackTitle.trim() || !newTrackBranch.trim()) {
                    toast.error("请填写支线名称与分支名");
                    return;
                  }
                  void runAction("dispatch", async () => {
                    const res = await dispatchTrack({
                      rootWorkspaceId: snapshot.rootWorkspaceId,
                      title: newTrackTitle.trim(),
                      branch: newTrackBranch.trim(),
                      ...(newTrackPrompt.trim() ? { prompt: newTrackPrompt.trim() } : {}),
                    });
                    setSnapshot(res.snapshot);
                    setDispatchOpen(false);
                    toast.show(`已切出子分支 ${res.branch}`, { variant: "success" });
                    if (res.agentId) {
                      navigation?.openAgent({ agentId: res.agentId });
                    } else {
                      navigation?.openWorkspace({ workspaceId: res.workspaceId });
                    }
                  });
                }}
              >
                <Text style={styles.btnAccentText}>创建并打开对话</Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
