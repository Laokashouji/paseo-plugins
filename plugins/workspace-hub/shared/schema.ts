import { z } from "zod";

export const HUB_META_ROOT_KEY = "workspaceHub.rootWorkspaceId";
export const AGENT_META_ROLE_KEY = "workspaceHub.role";

export const TrackStatusSchema = z.enum([
  "in_progress",
  "needs_decision",
  "blocked",
  "done",
]);
export type TrackStatus = z.infer<typeof TrackStatusSchema>;

export const IntegrationReadinessSchema = z.enum([
  "root",
  "ready",
  "dirty_worktree",
  "conflict",
  "dirty_and_conflict",
  "blocked_by_root_dirty",
  "up_to_date",
  "non_git",
]);
export type IntegrationReadiness = z.infer<typeof IntegrationReadinessSchema>;

export const SharedNoteSchema = z.object({
  id: z.string(),
  author: z.string(),
  text: z.string(),
  createdAt: z.string(),
});
export type SharedNote = z.infer<typeof SharedNoteSchema>;

export const TrackReportSchema = z.object({
  agentId: z.string(),
  status: TrackStatusSchema.optional(),
  summary: z.string().optional(),
  deliverables: z.array(z.string()).optional(),
  updatedAt: z.string(),
});
export type TrackReport = z.infer<typeof TrackReportSchema>;

export const StoredHubStateSchema = z.object({
  version: z.literal(1),
  rootWorkspaceId: z.string(),
  title: z.string().optional(),
  goal: z.string().default(""),
  integrationBranch: z.string().nullable().default(null),
  rules: z.array(z.string()).default([]),
  sharedNotes: z.array(SharedNoteSchema).default([]),
  attachedWorkspaceIds: z.array(z.string()).default([]),
  detachedWorkspaceIds: z.array(z.string()).default([]),
  coordinatorAgentId: z.string().nullable().default(null),
  reportsByAgentId: z.record(z.string(), TrackReportSchema).default({}),
  updatedAt: z.string(),
});
export type StoredHubState = z.infer<typeof StoredHubStateSchema>;

export const HubWorkspaceMemberSchema = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string(),
  isRoot: z.boolean(),
  membership: z.enum(["root", "child", "attached"]),
  branch: z.string().nullable(),
  lastCommit: z.string().nullable(),
  dirtyFiles: z.array(z.string()),
  aheadOfIntegration: z.number().int(),
  behindIntegration: z.number().int(),
  conflictFiles: z.array(z.string()),
  readiness: IntegrationReadinessSchema,
  readinessLabel: z.string(),
  activeAgentCount: z.number().int(),
});
export type HubWorkspaceMember = z.infer<typeof HubWorkspaceMemberSchema>;

export const HubTrackItemSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  workspaceTitle: z.string(),
  inRootWorktree: z.boolean(),
  title: z.string(),
  provider: z.string(),
  agentStatus: z.string(),
  isCoordinator: z.boolean(),
  status: TrackStatusSchema,
  summary: z.string(),
  summarySource: z.enum(["self_report", "auto_fallback"]),
  deliverables: z.array(z.string()),
  branch: z.string().nullable(),
  dirtyCount: z.number().int(),
  aheadOfIntegration: z.number().int(),
  behindIntegration: z.number().int(),
  conflictFiles: z.array(z.string()),
  readiness: IntegrationReadinessSchema,
  readinessLabel: z.string(),
  updatedAt: z.string(),
});
export type HubTrackItem = z.infer<typeof HubTrackItemSchema>;

export const FileOverlapSchema = z.object({
  file: z.string(),
  workspaces: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      branch: z.string().nullable(),
    }),
  ),
});
export type FileOverlap = z.infer<typeof FileOverlapSchema>;

export const OrphanWorkspaceCandidateSchema = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string(),
  branch: z.string().nullable(),
  parentWorkspaceTitle: z.string().nullable(),
  dirtyCount: z.number().int(),
  aheadOfIntegration: z.number().int(),
  conflictCount: z.number().int(),
});
export type OrphanWorkspaceCandidate = z.infer<typeof OrphanWorkspaceCandidateSchema>;

export const HubSummaryBadgeSchema = z.object({
  rootWorkspaceId: z.string(),
  hubTitle: z.string(),
  isHubMember: z.boolean(),
  isRoot: z.boolean(),
  configured: z.boolean(),
  trackCount: z.number().int(),
  conflictBranchCount: z.number().int(),
  readyBranchCount: z.number().int(),
  overlapFileCount: z.number().int(),
  integrationBranch: z.string().nullable(),
});
export type HubSummaryBadge = z.infer<typeof HubSummaryBadgeSchema>;

export const HubSnapshotSchema = z.object({
  rootWorkspaceId: z.string(),
  projectId: z.string(),
  title: z.string(),
  goal: z.string(),
  integrationBranch: z.string().nullable(),
  rules: z.array(z.string()),
  sharedNotes: z.array(SharedNoteSchema),
  coordinatorAgentId: z.string().nullable(),
  rootDirtyFiles: z.array(z.string()),
  workspaces: z.array(HubWorkspaceMemberSchema),
  tracks: z.array(HubTrackItemSchema),
  overlaps: z.array(FileOverlapSchema),
  orphanCandidates: z.array(OrphanWorkspaceCandidateSchema),
  summary: HubSummaryBadgeSchema,
  storageDir: z.string(),
  generatedAt: z.string(),
});
export type HubSnapshot = z.infer<typeof HubSnapshotSchema>;

export const HubListItemSchema = z.object({
  rootWorkspaceId: z.string(),
  projectId: z.string(),
  title: z.string(),
  goal: z.string(),
  integrationBranch: z.string().nullable(),
  workspaceCount: z.number().int(),
});
export type HubListItem = z.infer<typeof HubListItemSchema>;
