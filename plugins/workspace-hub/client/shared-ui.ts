import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginButtonRegistration,
  PluginHostNavigationActions,
} from "@getpaseo/plugin/client";
import type {
  HubSnapshot,
  HubSummaryBadge,
  HubTrackItem,
  IntegrationReadiness,
} from "../shared/schema";

let latestNavigation: PluginHostNavigationActions | null = null;

export function setLatestHubNavigation(nav: PluginHostNavigationActions | undefined): void {
  if (nav) latestNavigation = nav;
}

export function getLatestHubNavigation(): PluginHostNavigationActions | null {
  return latestNavigation;
}

export const activeHeaderButtons = new Map<string, PluginButtonRegistration>();

export function formatHeaderLabelFromSummary(summary: HubSummaryBadge): string {
  const { trackCount, conflictBranchCount, readyBranchCount } = summary;
  if (conflictBranchCount > 0) {
    return `主线 · ${trackCount} 支线 · ${conflictBranchCount} 冲突`;
  }
  if (readyBranchCount > 0) {
    return `主线 · ${trackCount} 支线 · ${readyBranchCount} 可汇合`;
  }
  return trackCount > 0 ? `主线 · ${trackCount} 支线` : "主线";
}

export function syncHeaderLabelsFromSnapshot(snap: HubSnapshot): void {
  const label = formatHeaderLabelFromSummary(snap.summary);
  for (const ws of snap.workspaces) {
    activeHeaderButtons.get(ws.id)?.update({ label });
  }
}

export function syncHeaderLabelFromBadge(workspaceId: string, badge: HubSummaryBadge): void {
  activeHeaderButtons.get(workspaceId)?.update({ label: formatHeaderLabelFromSummary(badge) });
}

export function toneColorForReadiness(
  readiness: IntegrationReadiness,
  theme: PluginTheme,
): string {
  switch (readiness) {
    case "conflict":
    case "dirty_and_conflict":
      return theme.colors.statusDanger;
    case "dirty_worktree":
    case "blocked_by_root_dirty":
      return theme.colors.statusWarning;
    case "ready":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function dotColorForTrack(track: HubTrackItem, theme: PluginTheme): string {
  if (track.readiness === "conflict" || track.readiness === "dirty_and_conflict" || track.status === "blocked") {
    return theme.colors.statusDanger;
  }
  if (track.readiness === "dirty_worktree" || track.readiness === "blocked_by_root_dirty" || track.status === "needs_decision") {
    return theme.colors.statusWarning;
  }
  if (track.readiness === "ready" || track.status === "done" || track.agentStatus === "running") {
    return theme.colors.statusSuccess;
  }
  return theme.colors.foregroundMuted;
}
