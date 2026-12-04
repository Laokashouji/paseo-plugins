import { EventEmitter } from "node:events";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginServerContext["paseo"];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["listWorkspaces"]>>[number];
type PaseoAgent = Awaited<ReturnType<PaseoApi["listAgents"]>>[number];
import {
  AGENT_META_ROLE_KEY,
  HUB_META_ROOT_KEY,
  type HubListItem,
  type HubSnapshot,
  type HubSummaryBadge,
  type HubTrackItem,
  type HubWorkspaceMember,
  type OrphanWorkspaceCandidate,
  type StoredHubState,
  type TrackStatus,
} from "../shared/schema";
import {
  commitAllChanges,
  computeOverlappingFiles,
  inspectBranchAgainstTarget,
  inspectGitWorkspace,
  mergeBranchIntoTarget,
  resolveIntegrationReadiness,
} from "./git";
import {
  createEmptyStoredHub,
  getHubDir,
  listAllStoredHubs,
  mutateStoredHub,
  readStoredHub,
  updateCwdIndex,
} from "./store";

function workspaceCwd(ws: PaseoWorkspace): string {
  return ws.workspaceDirectory ?? ws.projectRootPath;
}

function workspaceDisplayTitle(ws: PaseoWorkspace): string {
  return ws.title?.trim() || ws.name?.trim() || path.basename(workspaceCwd(ws));
}

function metadataString(meta: Record<string, unknown> | undefined | null, key: string): string | null {
  const val = meta?.[key];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function normalizeBranchSlug(branch: string): string {
  return branch
    .replace(/^refs\/heads\//, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export class WorkspaceHubService {
  private readonly events = new EventEmitter();

  constructor() {
    this.events.setMaxListeners(100);
  }

  onChange(listener: (rootWorkspaceId: string) => void): () => void {
    this.events.on("changed", listener);
    return () => {
      this.events.off("changed", listener);
    };
  }

  notifyChanged(rootWorkspaceId: string): void {
    this.events.emit("changed", rootWorkspaceId);
  }

  notifyAllChanged(): void {
    this.events.emit("changed", "*");
  }

  async resolveRootWorkspaceId(
    paseo: PaseoApi,
    workspaceId: string,
    allWorkspaces?: PaseoWorkspace[],
    allStored?: StoredHubState[],
  ): Promise<string> {
    const workspaces = allWorkspaces ?? (await paseo.workspaces.list()).entries;
    const storedList = allStored ?? (await listAllStoredHubs());
    const byId = new Map(workspaces.map((w) => [w.id, w]));

    // 1. 先检查是否有某个已保存主线显式挂入了该 workspace
    for (const stored of storedList) {
      if (stored.attachedWorkspaceIds.includes(workspaceId) && byId.has(stored.rootWorkspaceId)) {
        return stored.rootWorkspaceId;
      }
    }

    // 2. 再沿 metadata 与 parentWorkspaceId 向上追到根 workspace（防环保护）
    const visited = new Set<string>();
    let cursor = workspaceId;
    while (!visited.has(cursor)) {
      visited.add(cursor);
      const ws = byId.get(cursor);
      if (!ws) break;

      const metaRoot = metadataString(ws.metadata, HUB_META_ROOT_KEY);
      if (metaRoot && metaRoot !== cursor && byId.has(metaRoot)) {
        cursor = metaRoot;
        continue;
      }

      const parentId = ws.parentWorkspaceId;
      if (parentId && byId.has(parentId)) {
        const parentStored = storedList.find((s) => s.rootWorkspaceId === parentId);
        if (parentStored?.detachedWorkspaceIds.includes(cursor)) {
          break;
        }
        cursor = parentId;
        continue;
      }
      break;
    }
    return cursor;
  }

  async buildSnapshot(paseo: PaseoApi, workspaceId: string): Promise<HubSnapshot> {
    const [{ entries: allWorkspaces }, { entries: agentEntries }, allStored] = await Promise.all([
      paseo.workspaces.list(),
      paseo.agents.list({ scope: "active" }),
      listAllStoredHubs(),
    ]);
    const allAgents = agentEntries.map((entry) => entry.agent);

    const rootWorkspaceId = await this.resolveRootWorkspaceId(paseo, workspaceId, allWorkspaces, allStored);
    const byId = new Map(allWorkspaces.map((w) => [w.id, w]));
    const rootWs = byId.get(rootWorkspaceId) ?? byId.get(workspaceId);
    if (!rootWs) {
      throw new Error(`找不到对应的 Workspace：${workspaceId}`);
    }

    const stored = (await readStoredHub(rootWs.id)) ?? createEmptyStoredHub(rootWs.id);
    const detachedSet = new Set(stored.detachedWorkspaceIds);
    const attachedSet = new Set(stored.attachedWorkspaceIds);

    // 收集属于当前主线族的全部未归档 Workspace
    const memberWorkspaces: Array<{ ws: PaseoWorkspace; membership: "root" | "child" | "attached" }> = [
      { ws: rootWs, membership: "root" },
    ];
    const memberIds = new Set<string>([rootWs.id]);

    for (const ws of allWorkspaces) {
      if (ws.id === rootWs.id || ws.background) continue;
      if (detachedSet.has(ws.id)) continue;
      const metaRoot = metadataString(ws.metadata, HUB_META_ROOT_KEY);
      if (attachedSet.has(ws.id) || metaRoot === rootWs.id) {
        memberWorkspaces.push({ ws, membership: "attached" });
        memberIds.add(ws.id);
      } else if (ws.parentWorkspaceId === rootWs.id) {
        memberWorkspaces.push({ ws, membership: "child" });
        memberIds.add(ws.id);
      }
    }

    // 并发获取族内各 worktree 的确定性本地 Git 状态（0 Token）
    const gitByWsId = new Map<string, Awaited<ReturnType<typeof inspectGitWorkspace>>>();
    await Promise.all(
      memberWorkspaces.map(async ({ ws }) => {
        gitByWsId.set(ws.id, await inspectGitWorkspace(workspaceCwd(ws)));
      }),
    );

    const rootGit = gitByWsId.get(rootWs.id)!;
    const integrationBranch = stored.integrationBranch?.trim() || rootGit.branch || null;

    // 并发做每个子分支相对目标集成分支的 git merge-tree 无副作用预检
    const previewByWsId = new Map<string, Awaited<ReturnType<typeof inspectBranchAgainstTarget>>>();
    await Promise.all(
      memberWorkspaces.map(async ({ ws }) => {
        if (ws.id === rootWs.id) {
          previewByWsId.set(ws.id, { ahead: 0, behind: 0, conflictFiles: [] });
          return;
        }
        const git = gitByWsId.get(ws.id)!;
        previewByWsId.set(
          ws.id,
          await inspectBranchAgainstTarget(workspaceCwd(ws), git.branch, integrationBranch),
        );
      }),
    );

    // 过滤属于当前主线族的对话（隐藏 background 助手与已关闭子任务，保留顶层或未关闭对话）
    const groupAgents = allAgents.filter((agent) => {
      if (agent.background || !agent.workspaceId || !memberIds.has(agent.workspaceId)) return false;
      const isChildTask = Boolean(agent.labels?.["paseo.parent-agent-id"]);
      if (isChildTask && agent.status === "closed") return false;
      return true;
    });

    const activeCountByWs = new Map<string, number>();
    for (const agent of groupAgents) {
      if (!agent.workspaceId) continue;
      if (agent.status !== "closed") {
        activeCountByWs.set(agent.workspaceId, (activeCountByWs.get(agent.workspaceId) ?? 0) + 1);
      }
    }

    const workspaces: HubWorkspaceMember[] = memberWorkspaces.map(({ ws, membership }) => {
      const git = gitByWsId.get(ws.id)!;
      const preview = previewByWsId.get(ws.id)!;
      const isRoot = ws.id === rootWs.id;
      const readinessInfo = resolveIntegrationReadiness({
        isRoot,
        isGitRepo: git.isGitRepo,
        dirtyCount: git.dirtyFiles.length,
        rootDirtyCount: rootGit.dirtyFiles.length,
        ahead: preview.ahead,
        conflictCount: preview.conflictFiles.length,
      });
      return {
        id: ws.id,
        title: workspaceDisplayTitle(ws),
        cwd: workspaceCwd(ws),
        isRoot,
        membership,
        branch: git.branch,
        lastCommit: git.lastCommit,
        dirtyFiles: git.dirtyFiles,
        aheadOfIntegration: preview.ahead,
        behindIntegration: preview.behind,
        conflictFiles: preview.conflictFiles,
        readiness: readinessInfo.readiness,
        readinessLabel: readinessInfo.label,
        activeAgentCount: activeCountByWs.get(ws.id) ?? 0,
      };
    });

    const memberMap = new Map(workspaces.map((w) => [w.id, w]));

    // 检测当前生效的统筹对话
    const coordinatorAgent =
      groupAgents.find((a) => a.id === stored.coordinatorAgentId) ??
      groupAgents.find((a) => metadataString(a.metadata, AGENT_META_ROLE_KEY) === "coordinator") ??
      null;

    // 组装支线列表（每条对话自动归入对应支线，未主动汇报则零 Token 确定性兜底）
    const tracks: HubTrackItem[] = groupAgents
      .filter((a) => a.id !== coordinatorAgent?.id)
      .map((agent) => {
        const wsInfo = memberMap.get(agent.workspaceId!)!;
        const report = stored.reportsByAgentId[agent.id];
        const status: TrackStatus =
          report?.status ??
          (wsInfo.readiness === "conflict" || wsInfo.readiness === "dirty_and_conflict"
            ? "blocked"
            : agent.status === "closed"
              ? "done"
              : "in_progress");

        const fallbackSummary = wsInfo.dirtyFiles.length > 0
          ? `未提交 ${wsInfo.dirtyFiles.length} 个文件（${wsInfo.dirtyFiles.slice(0, 2).join("、")}${wsInfo.dirtyFiles.length > 2 ? "等" : ""}）`
          : wsInfo.aheadOfIntegration > 0
            ? `分支领先集成分支 ${wsInfo.aheadOfIntegration} 次提交${wsInfo.lastCommit ? `：${wsInfo.lastCommit}` : ""}`
            : wsInfo.lastCommit
              ? `最新提交：${wsInfo.lastCommit}`
              : `当前状态：${agent.status}`;

        return {
          agentId: agent.id,
          workspaceId: wsInfo.id,
          workspaceTitle: wsInfo.title,
          inRootWorktree: wsInfo.isRoot,
          title: agent.title?.trim() || `${wsInfo.title}（未命名对话）`,
          provider: agent.provider,
          agentStatus: agent.status,
          isCoordinator: false,
          status,
          summary: report?.summary?.trim() || fallbackSummary,
          summarySource: report?.summary?.trim() ? ("self_report" as const) : ("auto_fallback" as const),
          deliverables: report?.deliverables ?? [],
          branch: wsInfo.branch,
          dirtyCount: wsInfo.dirtyFiles.length,
          aheadOfIntegration: wsInfo.aheadOfIntegration,
          behindIntegration: wsInfo.behindIntegration,
          conflictFiles: wsInfo.conflictFiles,
          readiness: wsInfo.readiness,
          readinessLabel: wsInfo.readinessLabel,
          updatedAt: report?.updatedAt ?? agent.updatedAt,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    // 如果某个子 worktree 里暂时没有未归档对话，但还有未提交改动或待汇合提交，也补一条占位支线防止漏看
    for (const wsInfo of workspaces) {
      if (wsInfo.isRoot) continue;
      const hasTrack = tracks.some((t) => t.workspaceId === wsInfo.id);
      if (!hasTrack && (wsInfo.dirtyFiles.length > 0 || wsInfo.aheadOfIntegration > 0)) {
        tracks.push({
          agentId: `ws:${wsInfo.id}`,
          workspaceId: wsInfo.id,
          workspaceTitle: wsInfo.title,
          inRootWorktree: false,
          title: wsInfo.title,
          provider: "worktree",
          agentStatus: "closed",
          isCoordinator: false,
          status: wsInfo.conflictFiles.length > 0 ? "blocked" : "in_progress",
          summary:
            wsInfo.dirtyFiles.length > 0
              ? `子 worktree 有 ${wsInfo.dirtyFiles.length} 个未提交改动（对话已关闭）`
              : `子分支领先集成分支 ${wsInfo.aheadOfIntegration} 次提交，待汇合`,
          summarySource: "auto_fallback",
          deliverables: [],
          branch: wsInfo.branch,
          dirtyCount: wsInfo.dirtyFiles.length,
          aheadOfIntegration: wsInfo.aheadOfIntegration,
          behindIntegration: wsInfo.behindIntegration,
          conflictFiles: wsInfo.conflictFiles,
          readiness: wsInfo.readiness,
          readinessLabel: wsInfo.readinessLabel,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    const overlaps = computeOverlappingFiles(workspaces);

    // 发现同一项目下未归入当前主线的游离 worktree（最多展示 6 个）
    const sameProjectCandidates = allWorkspaces
      .filter(
        (w) =>
          !w.background &&
          !memberIds.has(w.id) &&
          w.projectId === rootWs.projectId &&
          w.workspaceKind === "worktree",
      )
      .slice(0, 6);

    const orphanCandidates: OrphanWorkspaceCandidate[] = await Promise.all(
      sameProjectCandidates.map(async (w) => {
        const git = await inspectGitWorkspace(workspaceCwd(w));
        const preview = await inspectBranchAgainstTarget(workspaceCwd(w), git.branch, integrationBranch);
        const parentWs = w.parentWorkspaceId ? byId.get(w.parentWorkspaceId) : null;
        return {
          id: w.id,
          title: workspaceDisplayTitle(w),
          cwd: workspaceCwd(w),
          branch: git.branch,
          parentWorkspaceTitle: parentWs ? workspaceDisplayTitle(parentWs) : null,
          dirtyCount: git.dirtyFiles.length,
          aheadOfIntegration: preview.ahead,
          conflictCount: preview.conflictFiles.length,
        };
      }),
    );

    const conflictBranchCount = workspaces.filter(
      (w) => !w.isRoot && (w.readiness === "conflict" || w.readiness === "dirty_and_conflict"),
    ).length;
    const readyBranchCount = workspaces.filter((w) => !w.isRoot && w.readiness === "ready").length;
    const configured = Boolean(
      stored.goal.trim() ||
        stored.sharedNotes.length > 0 ||
        stored.attachedWorkspaceIds.length > 0 ||
        stored.coordinatorAgentId ||
        workspaces.length > 1 ||
        tracks.length > 1,
    );

    const title = workspaceDisplayTitle(rootWs);
    const summary: HubSummaryBadge = {
      rootWorkspaceId: rootWs.id,
      hubTitle: title,
      isHubMember: true,
      isRoot: workspaceId === rootWs.id,
      configured,
      trackCount: tracks.length,
      conflictBranchCount,
      readyBranchCount,
      overlapFileCount: overlaps.length,
      integrationBranch,
    };

    // 静默同步目录索引供独立 CLI 使用
    void updateCwdIndex(workspaces.map((w) => ({ cwd: w.cwd, rootWorkspaceId: rootWs.id }))).catch(() => {});

    return {
      rootWorkspaceId: rootWs.id,
      projectId: rootWs.projectId,
      title,
      goal: stored.goal,
      integrationBranch,
      rules: stored.rules,
      sharedNotes: stored.sharedNotes,
      coordinatorAgentId: coordinatorAgent?.id ?? null,
      rootDirtyFiles: rootGit.dirtyFiles,
      workspaces,
      tracks,
      overlaps,
      orphanCandidates,
      summary,
      storageDir: getHubDir(rootWs.id),
      generatedAt: new Date().toISOString(),
    };
  }

  async getBadge(paseo: PaseoApi, workspaceId: string): Promise<HubSummaryBadge | null> {
    try {
      const snapshot = await this.buildSnapshot(paseo, workspaceId);
      return snapshot.summary;
    } catch {
      return null;
    }
  }

  async listHubs(paseo: PaseoApi, filter?: { projectId?: string; query?: string }): Promise<HubListItem[]> {
    const [{ entries: allWorkspaces }, allStored] = await Promise.all([
      paseo.workspaces.list(),
      listAllStoredHubs(),
    ]);
    const storedById = new Map(allStored.map((s) => [s.rootWorkspaceId, s]));
    const childCountByParent = new Map<string, number>();
    for (const w of allWorkspaces) {
      if (w.parentWorkspaceId) {
        childCountByParent.set(w.parentWorkspaceId, (childCountByParent.get(w.parentWorkspaceId) ?? 0) + 1);
      }
    }

    const q = filter?.query?.trim().toLowerCase() ?? "";
    const items: HubListItem[] = [];
    for (const w of allWorkspaces) {
      if (w.background) continue;
      if (filter?.projectId && w.projectId !== filter.projectId) continue;
      // 只把根 workspace 或已配置为主线的 workspace 作为候选主线
      const stored = storedById.get(w.id);
      const isRootCandidate = !w.parentWorkspaceId || Boolean(stored);
      if (!isRootCandidate) continue;
      const title = workspaceDisplayTitle(w);
      if (q && !title.toLowerCase().includes(q) && !(stored?.goal ?? "").toLowerCase().includes(q)) {
        continue;
      }
      const git = await inspectGitWorkspace(workspaceCwd(w));
      items.push({
        rootWorkspaceId: w.id,
        projectId: w.projectId,
        title,
        goal: stored?.goal ?? "",
        integrationBranch: stored?.integrationBranch ?? git.branch,
        workspaceCount: 1 + (childCountByParent.get(w.id) ?? 0) + (stored?.attachedWorkspaceIds.length ?? 0),
      });
    }

    return items.sort((a, b) => b.workspaceCount - a.workspaceCount || a.title.localeCompare(b.title));
  }

  async updateBrief(
    paseo: PaseoApi,
    input: { workspaceId: string; goal?: string; integrationBranch?: string | null; rules?: string[] },
  ): Promise<HubSnapshot> {
    const rootId = await this.resolveRootWorkspaceId(paseo, input.workspaceId);
    const { entries } = await paseo.workspaces.list();
    const rootWs = entries.find((w) => w.id === rootId);
    await mutateStoredHub(rootId, (cur) => ({
      ...cur,
      title: rootWs ? workspaceDisplayTitle(rootWs) : cur.title,
      goal: input.goal !== undefined ? input.goal.trim() : cur.goal,
      integrationBranch: input.integrationBranch !== undefined ? input.integrationBranch : cur.integrationBranch,
      rules: input.rules !== undefined ? input.rules : cur.rules,
    }));
    this.notifyChanged(rootId);
    return this.buildSnapshot(paseo, rootId);
  }

  async addNote(paseo: PaseoApi, input: { workspaceId: string; text: string; author?: string }): Promise<HubSnapshot> {
    const rootId = await this.resolveRootWorkspaceId(paseo, input.workspaceId);
    const text = input.text.trim();
    if (!text) throw new Error("共享备忘内容不能为空。");
    await mutateStoredHub(rootId, (cur) => ({
      ...cur,
      sharedNotes: [
        ...cur.sharedNotes,
        {
          id: `note_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
          author: input.author?.trim() || "手动记录",
          text,
          createdAt: new Date().toISOString(),
        },
      ],
    }));
    this.notifyChanged(rootId);
    return this.buildSnapshot(paseo, rootId);
  }

  async removeNote(paseo: PaseoApi, input: { workspaceId: string; noteId: string }): Promise<HubSnapshot> {
    const rootId = await this.resolveRootWorkspaceId(paseo, input.workspaceId);
    await mutateStoredHub(rootId, (cur) => ({
      ...cur,
      sharedNotes: cur.sharedNotes.filter((n) => n.id !== input.noteId),
    }));
    this.notifyChanged(rootId);
    return this.buildSnapshot(paseo, rootId);
  }

  async attachWorkspace(paseo: PaseoApi, rootWorkspaceId: string, targetWorkspaceId: string): Promise<HubSnapshot> {
    if (rootWorkspaceId === targetWorkspaceId) {
      throw new Error("不能将根 Workspace 重复归入自身。");
    }
    await mutateStoredHub(rootWorkspaceId, (cur) => ({
      ...cur,
      attachedWorkspaceIds: Array.from(new Set([...cur.attachedWorkspaceIds, targetWorkspaceId])),
      detachedWorkspaceIds: cur.detachedWorkspaceIds.filter((id) => id !== targetWorkspaceId),
    }));
    try {
      await paseo.workspaces.ref(targetWorkspaceId).setMetadata({ [HUB_META_ROOT_KEY]: rootWorkspaceId });
    } catch {
      // 旧版 host 不支持 entityMetadata 时，仍可通过本地 store 生效
    }
    this.notifyChanged(rootWorkspaceId);
    return this.buildSnapshot(paseo, rootWorkspaceId);
  }

  async detachWorkspace(
    paseo: PaseoApi,
    rootWorkspaceId: string,
    targetWorkspaceId: string,
    force = false,
  ): Promise<HubSnapshot> {
    if (rootWorkspaceId === targetWorkspaceId) {
      throw new Error("不能移出主线的根 Workspace。");
    }
    const snap = await this.buildSnapshot(paseo, rootWorkspaceId);
    const target = snap.workspaces.find((w) => w.id === targetWorkspaceId);
    if (target && !force && (target.dirtyFiles.length > 0 || target.aheadOfIntegration > 0)) {
      throw new Error(
        `「${target.title}」尚有 ${target.aheadOfIntegration} 个未汇合提交与 ${target.dirtyFiles.length} 个未提交改动，移出可能导致改动失联。`,
      );
    }
    await mutateStoredHub(rootWorkspaceId, (cur) => ({
      ...cur,
      attachedWorkspaceIds: cur.attachedWorkspaceIds.filter((id) => id !== targetWorkspaceId),
      detachedWorkspaceIds: Array.from(new Set([...cur.detachedWorkspaceIds, targetWorkspaceId])),
    }));
    try {
      await paseo.workspaces.ref(targetWorkspaceId).setMetadata({ [HUB_META_ROOT_KEY]: null });
    } catch {
      // 忽略旧版 host
    }
    this.notifyChanged(rootWorkspaceId);
    return this.buildSnapshot(paseo, rootWorkspaceId);
  }

  async updateTrackReport(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      agentId: string;
      status?: TrackStatus;
      summary?: string;
      deliverables?: string[];
    },
  ): Promise<HubSnapshot> {
    const rootId = await this.resolveRootWorkspaceId(paseo, input.workspaceId);
    await mutateStoredHub(rootId, (cur) => {
      const prev = cur.reportsByAgentId[input.agentId];
      return {
        ...cur,
        reportsByAgentId: {
          ...cur.reportsByAgentId,
          [input.agentId]: {
            agentId: input.agentId,
            status: input.status ?? prev?.status,
            summary: input.summary !== undefined ? input.summary.trim() : prev?.summary,
            deliverables: input.deliverables ?? prev?.deliverables,
            updatedAt: new Date().toISOString(),
          },
        },
      };
    });
    this.notifyChanged(rootId);
    return this.buildSnapshot(paseo, rootId);
  }

  async commitWorkspace(
    paseo: PaseoApi,
    input: { rootWorkspaceId: string; targetWorkspaceId: string; message?: string },
  ) {
    const snap = await this.buildSnapshot(paseo, input.rootWorkspaceId);
    const target = snap.workspaces.find((w) => w.id === input.targetWorkspaceId);
    if (!target) throw new Error(`主线中找不到目标 Workspace：${input.targetWorkspaceId}`);
    const commitMsg = input.message?.trim() || `chore(workspace-hub): 提交 ${target.title} 阶段改动`;
    const result = await commitAllChanges(target.cwd, commitMsg);
    this.notifyChanged(snap.rootWorkspaceId);
    const nextSnap = await this.buildSnapshot(paseo, snap.rootWorkspaceId);
    return { ...result, snapshot: nextSnap };
  }

  async integrateBranch(
    paseo: PaseoApi,
    input: { rootWorkspaceId: string; sourceWorkspaceId: string; archiveAfterMerge?: boolean },
  ) {
    const snap = await this.buildSnapshot(paseo, input.rootWorkspaceId);
    const root = snap.workspaces.find((w) => w.isRoot);
    const source = snap.workspaces.find((w) => w.id === input.sourceWorkspaceId);
    if (!root || !source || source.isRoot) {
      throw new Error("请选择主线下的子分支 Workspace 执行汇合。");
    }
    if (!snap.integrationBranch || !source.branch) {
      throw new Error("主线或子工作区缺少有效 Git 分支信息，无法执行汇合。");
    }

    const result = await mergeBranchIntoTarget({
      targetCwd: root.cwd,
      targetBranch: snap.integrationBranch,
      sourceCwd: source.cwd,
      sourceBranch: source.branch,
    });

    if (result.ok && input.archiveAfterMerge) {
      try {
        await paseo.workspaces.archive(source.id);
      } catch (err) {
        result.message += `（归档子 Workspace 时提示：${err instanceof Error ? err.message : String(err)}）`;
      }
    }

    this.notifyChanged(snap.rootWorkspaceId);
    const nextSnap = await this.buildSnapshot(paseo, snap.rootWorkspaceId);
    return { ...result, snapshot: nextSnap };
  }

  private async pickPreferredProviderConfig(paseo: PaseoApi, workspaceId: string): Promise<{
    provider: string;
    thinkingOptionId?: string;
    modeId?: string;
  }> {
    const { entries } = await paseo.agents.list({ scope: "active" });
    const sibling = entries
      .map((e) => e.agent)
      .find((a) => a.workspaceId === workspaceId && !a.background && a.provider);
    if (sibling) {
      const providerSpec = sibling.model ? `${sibling.provider}/${sibling.model}` : sibling.provider;
      return {
        provider: providerSpec,
        ...(sibling.thinkingOptionId ? { thinkingOptionId: sibling.thinkingOptionId } : {}),
        ...(sibling.currentModeId ? { modeId: sibling.currentModeId } : {}),
      };
    }
    const available = await paseo.providers.listAvailable();
    const first = available.providers.find((p) => p.available);
    if (!first) {
      throw new Error("当前主机没有可用的 Agent Provider，请先在设置中启用至少一个 Provider。");
    }
    return { provider: first.provider };
  }

  async openOrCreateCoordinator(
    paseo: PaseoApi,
    input: { workspaceId: string; initialPrompt?: string },
  ): Promise<{ agentId: string; created: boolean; snapshot: HubSnapshot }> {
    const snap = await this.buildSnapshot(paseo, input.workspaceId);
    if (snap.coordinatorAgentId) {
      if (input.initialPrompt?.trim()) {
        await paseo.agents.ref(snap.coordinatorAgentId).send(input.initialPrompt.trim());
      }
      return { agentId: snap.coordinatorAgentId, created: false, snapshot: snap };
    }

    const rootWs = snap.workspaces.find((w) => w.isRoot)!;
    const providerCfg = await this.pickPreferredProviderConfig(paseo, rootWs.id);

    const prompt =
      input.initialPrompt?.trim() ||
      `你是工作主线「${snap.title}」的主线统筹对话（目标集成分支：${snap.integrationBranch ?? "待定"}）。请先调用 hub_get_context() 汇总当前所有支线的进度、重叠文件与 git merge-tree 冲突状态，给出清晰的当前全盘与推荐汇合顺序。`;

    const createdAgent = await paseo.workspaces.ref(rootWs.id).agents.create({
      title: `主线统筹 · ${snap.title}`,
      config: providerCfg,
      metadata: {
        [AGENT_META_ROLE_KEY]: "coordinator",
        [HUB_META_ROOT_KEY]: rootWs.id,
      },
      prompt,
    });

    await mutateStoredHub(rootWs.id, (cur) => ({
      ...cur,
      title: snap.title,
      coordinatorAgentId: createdAgent.id,
    }));

    this.notifyChanged(rootWs.id);
    const nextSnap = await this.buildSnapshot(paseo, rootWs.id);
    return { agentId: createdAgent.id, created: true, snapshot: nextSnap };
  }

  async dispatchTrack(
    paseo: PaseoApi,
    input: { rootWorkspaceId: string; title: string; branch: string; prompt?: string },
  ): Promise<{ workspaceId: string; agentId: string | null; branch: string; snapshot: HubSnapshot }> {
    const snap = await this.buildSnapshot(paseo, input.rootWorkspaceId);
    const rootWs = snap.workspaces.find((w) => w.isRoot);
    if (!rootWs) throw new Error("找不到主线根 Workspace。");

    const branchName = input.branch.trim();
    const slug = normalizeBranchSlug(branchName) || `track-${Date.now()}`;
    const providerCfg = await this.pickPreferredProviderConfig(paseo, rootWs.id);

    const taskPrompt =
      input.prompt?.trim() ||
      `你正在主线「${snap.title}」的独立子分支 ${branchName}（基于集成分支 ${snap.integrationBranch ?? "当前分支"}）推进支线任务「${input.title.trim()}」。开工前请先调用 hub_get_context() 了解主线目标与其他支线分工，阶段完成后顺手调用 hub_update_track() 同步一句进展。`;

    const createdWs = await paseo.workspaces.create({
      title: input.title.trim(),
      metadata: {
        [HUB_META_ROOT_KEY]: rootWs.id,
      },
      source: {
        kind: "worktree",
        cwd: rootWs.cwd,
        projectId: snap.projectId,
        action: "branch-off",
        ...(snap.integrationBranch ? { baseBranch: snap.integrationBranch } : {}),
        branchName,
        worktreeSlug: slug,
      },
    });

    await mutateStoredHub(rootWs.id, (cur) => ({
      ...cur,
      title: snap.title,
      attachedWorkspaceIds: Array.from(new Set([...cur.attachedWorkspaceIds, createdWs.id])),
    }));

    let agentId: string | null = null;
    try {
      const createdAgent = await createdWs.agents.create({
        title: input.title.trim(),
        config: providerCfg,
        metadata: { [HUB_META_ROOT_KEY]: rootWs.id },
        prompt: taskPrompt,
      });
      agentId = createdAgent.id;
    } catch {
      // 即使首条对话创建失败，已切好的子 worktree 也保留供用户打开
    }

    this.notifyChanged(rootWs.id);
    const nextSnap = await this.buildSnapshot(paseo, rootWs.id);
    return { workspaceId: createdWs.id, agentId, branch: branchName, snapshot: nextSnap };
  }

  async readSiblingConclusion(paseo: PaseoApi, targetAgentId: string): Promise<{
    agentId: string;
    title: string | null;
    status: string | null;
    latestReply: string;
  }> {
    const ref = paseo.agents.ref(targetAgentId);
    const fetched = await ref.refresh();
    const page = await ref.timeline.refetch({ direction: "tail", limit: 2, wholeTurns: true });
    const chunks: string[] = [];
    for (const entry of page.entries) {
      const item = entry.item as { type?: string; text?: string };
      if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
        chunks.push(item.text.trim());
      }
    }
    const latestReply = chunks.slice(-2).join("\n\n").slice(0, 4000) || "（该兄弟对话暂无助手文本回复）";
    return {
      agentId: targetAgentId,
      title: fetched?.agent.title ?? null,
      status: fetched?.agent.status ?? null,
      latestReply,
    };
  }
}

export function formatHubContextForAgent(snap: HubSnapshot, callerAgentId: string): string {
  const payload = {
    hub: {
      rootWorkspaceId: snap.rootWorkspaceId,
      title: snap.title,
      goal: snap.goal || "(未填写主线目标)",
      integrationBranch: snap.integrationBranch,
      rules: snap.rules,
      sharedNotes: snap.sharedNotes.map((n) => `[${n.author}] ${n.text}`),
      storageDir: snap.storageDir,
    },
    rootWorkspaceDirtyFiles: snap.rootDirtyFiles,
    fileOverlapWarnings: snap.overlaps.map((o) => ({
      file: o.file,
      touchedByBranches: o.workspaces.map((w) => w.branch ?? w.title),
    })),
    tracks: snap.tracks.map((t) => ({
      agentId: t.agentId,
      isCurrentAgent: t.agentId === callerAgentId,
      title: t.title,
      status: t.status,
      branch: t.branch,
      readiness: t.readinessLabel,
      conflictFiles: t.conflictFiles,
      summary: t.summary,
      deliverables: t.deliverables,
    })),
  };
  return JSON.stringify(payload, null, 2);
}
