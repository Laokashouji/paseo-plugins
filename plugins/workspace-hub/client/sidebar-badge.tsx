import {
  useRpc,
  useWorkspace,
  useWorkspaces,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { getHubBadgeRpc } from "../shared/rpc";
import { HUB_META_ROOT_KEY, type HubSummaryBadge } from "../shared/schema";
import { syncHeaderLabelFromBadge } from "./shared-ui";

// 侧边栏安静微标：仅在根 Workspace 具备多支线/子 worktree/冲突时展示 1 行紧凑提示
export function HubSidebarBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const getBadge = useRpc(getHubBadgeRpc);
  const wsInfo = useWorkspace(workspaceId, (w) => ({
    id: w.id,
    hasParent: Boolean(w.parentWorkspace),
    hasHubMeta: Boolean(w.metadata?.[HUB_META_ROOT_KEY]),
    status: w.status,
  }));
  // 统计当前是否有子 workspace 挂在此 workspace 下（同步客户端状态，零 RPC）
  const childRefs = useWorkspaces({ where: (w) => w.parentWorkspace?.id === workspaceId });
  const shouldFetch = Boolean(wsInfo && !wsInfo.hasParent && (childRefs.length > 0 || wsInfo.hasHubMeta));

  const [badge, setBadge] = useState<HubSummaryBadge | null>(null);

  useEffect(() => {
    if (!shouldFetch) {
      setBadge(null);
      return;
    }
    let active = true;
    void getBadge({ workspaceId })
      .then((res) => {
        if (active) {
          setBadge(res);
          if (res) syncHeaderLabelFromBadge(workspaceId, res);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [shouldFetch, workspaceId, childRefs.length, wsInfo?.status, getBadge]);

  if (!badge || !badge.isRoot || !badge.configured) return null;

  const parts = [`${badge.trackCount} 支线`];
  let tone: "muted" | "success" | "warning" | "danger" = "muted";

  if (badge.conflictBranchCount > 0) {
    parts.push(`${badge.conflictBranchCount} 冲突`);
    tone = "danger";
  } else if (badge.overlapFileCount > 0) {
    parts.push(`${badge.overlapFileCount} 重叠`);
    tone = "warning";
  } else if (badge.readyBranchCount > 0) {
    parts.push(`${badge.readyBranchCount} 可汇合`);
    tone = "success";
  }

  return <WorkspaceRowBadge icon="GitBranch" label={parts.join(" · ")} tone={tone} />;
}
