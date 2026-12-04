import { useNewWorkspace, useRpc } from "@getpaseo/plugin/client";
import { Combobox, type ComboboxItem } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { listHubsRpc } from "../shared/rpc";
import { HUB_META_ROOT_KEY } from "../shared/schema";

interface HubChoice extends ComboboxItem {
  rootWorkspaceId: string;
  integrationBranch: string | null;
}

const HUB_TITLE_META_KEY = "workspaceHub.rootTitle";

// 在 New workspace 页面提供「加入已有主线」选择器：选中后自动以主线集成分支作为基线切出
export function NewWorkspaceHubField() {
  const newWorkspace = useNewWorkspace();
  const listHubs = useRpc(listHubsRpc);

  const selectedRootId = newWorkspace.metadata[HUB_META_ROOT_KEY];
  const selectedTitle = newWorkspace.metadata[HUB_TITLE_META_KEY];

  const currentValue = useMemo<ComboboxItem | null>(() => {
    if (typeof selectedRootId !== "string" || !selectedRootId) return null;
    return {
      id: selectedRootId,
      label: typeof selectedTitle === "string" && selectedTitle ? selectedTitle : selectedRootId,
    };
  }, [selectedRootId, selectedTitle]);

  return (
    <Combobox<HubChoice>
      title="工作主线"
      icon="GitBranch"
      disabled={!newWorkspace.project}
      value={currentValue}
      search={async ({ query }) => {
        const res = await listHubs({
          projectId: newWorkspace.project?.id,
          query,
        });
        return res.hubs.map((hub) => ({
          id: hub.rootWorkspaceId,
          label: hub.title,
          description: hub.integrationBranch
            ? `集成分支 ${hub.integrationBranch}${hub.goal ? ` · ${hub.goal}` : ""}`
            : hub.goal || undefined,
          rootWorkspaceId: hub.rootWorkspaceId,
          integrationBranch: hub.integrationBranch,
        }));
      }}
      onSelect={async ({ item }) => {
        await newWorkspace.setMetadata({
          [HUB_META_ROOT_KEY]: item.rootWorkspaceId,
          [HUB_TITLE_META_KEY]: item.label,
        });
        if (item.integrationBranch && newWorkspace.project) {
          try {
            await newWorkspace.setIsolation("worktree");
            await newWorkspace.setBaseRef({ type: "branch", name: item.integrationBranch });
          } catch {
            // 非 Git 目录或不允许 worktree 时保持原隔离方式
          }
        }
      }}
    />
  );
}
