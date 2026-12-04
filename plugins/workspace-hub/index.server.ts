import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  addSharedNoteRpc,
  attachWorkspaceRpc,
  commitWorkspaceRpc,
  detachWorkspaceRpc,
  dispatchTrackRpc,
  getHubBadgeRpc,
  getHubSnapshotRpc,
  integrateBranchRpc,
  listHubsRpc,
  openOrCreateCoordinatorRpc,
  removeSharedNoteRpc,
  updateBriefRpc,
  updateTrackRpc,
  watchHubSubscription,
} from "./shared/rpc";
import { WorkspaceHubService } from "./server/hub-service";
import { attachHubTools } from "./server/tools";

export default function contribute(server: PluginServerContext) {
  const service = new WorkspaceHubService();

  server.handle(getHubSnapshotRpc, ({ workspaceId }, { paseo }) => service.buildSnapshot(paseo, workspaceId));
  server.handle(getHubBadgeRpc, ({ workspaceId }, { paseo }) => service.getBadge(paseo, workspaceId));
  server.handle(listHubsRpc, async (input, { paseo }) => ({ hubs: await service.listHubs(paseo, input) }));
  server.handle(updateBriefRpc, (input, { paseo }) => service.updateBrief(paseo, input));
  server.handle(addSharedNoteRpc, (input, { paseo }) => service.addNote(paseo, input));
  server.handle(removeSharedNoteRpc, (input, { paseo }) => service.removeNote(paseo, input));
  server.handle(attachWorkspaceRpc, ({ rootWorkspaceId, targetWorkspaceId }, { paseo }) =>
    service.attachWorkspace(paseo, rootWorkspaceId, targetWorkspaceId),
  );
  server.handle(detachWorkspaceRpc, ({ rootWorkspaceId, targetWorkspaceId, force }, { paseo }) =>
    service.detachWorkspace(paseo, rootWorkspaceId, targetWorkspaceId, force),
  );
  server.handle(updateTrackRpc, (input, { paseo }) => service.updateTrackReport(paseo, input));
  server.handle(commitWorkspaceRpc, (input, { paseo }) => service.commitWorkspace(paseo, input));
  server.handle(integrateBranchRpc, (input, { paseo }) => service.integrateBranch(paseo, input));
  server.handle(dispatchTrackRpc, (input, { paseo }) => service.dispatchTrack(paseo, input));
  server.handle(openOrCreateCoordinatorRpc, (input, { paseo }) => service.openOrCreateCoordinator(paseo, input));

  // 事件驱动实时订阅：只在主线状态变更或相关对话回合结束后推送，绝不轮询
  server.handle(watchHubSubscription, ({ workspaceId }, { paseo, push, signal }) => {
    let resolvedRootId: string | null = null;
    let inFlight = false;
    let dirty = false;

    const pushLatest = async () => {
      if (signal.aborted) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      try {
        do {
          dirty = false;
          const snap = await service.buildSnapshot(paseo, workspaceId);
          resolvedRootId = snap.rootWorkspaceId;
          if (!signal.aborted) {
            await push(snap);
          }
        } while (dirty && !signal.aborted);
      } catch {
        // 忽略瞬时快照拉取失败，等待下一次事件触发
      } finally {
        inFlight = false;
      }
    };

    const off = service.onChange((changedRootId) => {
      if (signal.aborted) return;
      if (changedRootId === "*" || !resolvedRootId || changedRootId === resolvedRootId) {
        void pushLatest();
      }
    });

    signal.addEventListener("abort", off, { once: true });
    void pushLatest();
  });

  const cleanups: Array<() => void> = [];
  cleanups.push(attachHubTools(server, service));

  // 监听对话与 Workspace 生命周期事件，自动刷新所属主线（0 轮询）
  const notifyForWorkspace = async (workspaceId: string | null, paseo: Parameters<typeof service.resolveRootWorkspaceId>[0]) => {
    if (!workspaceId) return;
    try {
      const rootId = await service.resolveRootWorkspaceId(paseo, workspaceId);
      service.notifyChanged(rootId);
    } catch {
      service.notifyAllChanged();
    }
  };

  cleanups.push(
    server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
      await notifyForWorkspace(agent.workspaceId, paseo);
    }),
  );
  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
      await notifyForWorkspace(agent.workspaceId, paseo);
    }),
  );
  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      await notifyForWorkspace(agent.workspaceId, paseo);
    }),
  );
  cleanups.push(
    server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
      await notifyForWorkspace(workspace.id, paseo);
    }),
  );
  cleanups.push(
    server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
      await notifyForWorkspace(workspace.id, paseo);
    }),
  );

  return () => {
    for (const stop of cleanups) stop();
  };
}
