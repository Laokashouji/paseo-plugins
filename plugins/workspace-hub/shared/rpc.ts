import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  HubListItemSchema,
  HubSnapshotSchema,
  HubSummaryBadgeSchema,
  TrackStatusSchema,
} from "./schema";

export const getHubSnapshotRpc = defineRpc({
  name: "hub.get_snapshot",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: HubSnapshotSchema,
});

export const getHubBadgeRpc = defineRpc({
  name: "hub.get_badge",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: HubSummaryBadgeSchema.nullable(),
});

export const listHubsRpc = defineRpc({
  name: "hub.list",
  input: z.object({
    projectId: z.string().optional(),
    query: z.string().optional(),
  }),
  output: z.object({
    hubs: z.array(HubListItemSchema),
  }),
});

export const updateBriefRpc = defineRpc({
  name: "hub.update_brief",
  input: z.object({
    workspaceId: z.string().min(1),
    goal: z.string().optional(),
    integrationBranch: z.string().nullable().optional(),
    rules: z.array(z.string()).optional(),
  }),
  output: HubSnapshotSchema,
});

export const addSharedNoteRpc = defineRpc({
  name: "hub.add_note",
  input: z.object({
    workspaceId: z.string().min(1),
    text: z.string().min(1),
    author: z.string().optional(),
  }),
  output: HubSnapshotSchema,
});

export const removeSharedNoteRpc = defineRpc({
  name: "hub.remove_note",
  input: z.object({
    workspaceId: z.string().min(1),
    noteId: z.string().min(1),
  }),
  output: HubSnapshotSchema,
});

export const attachWorkspaceRpc = defineRpc({
  name: "hub.attach_workspace",
  input: z.object({
    rootWorkspaceId: z.string().min(1),
    targetWorkspaceId: z.string().min(1),
  }),
  output: HubSnapshotSchema,
});

export const detachWorkspaceRpc = defineRpc({
  name: "hub.detach_workspace",
  input: z.object({
    rootWorkspaceId: z.string().min(1),
    targetWorkspaceId: z.string().min(1),
    force: z.boolean().optional(),
  }),
  output: HubSnapshotSchema,
});

export const updateTrackRpc = defineRpc({
  name: "hub.update_track",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    status: TrackStatusSchema.optional(),
    summary: z.string().optional(),
    deliverables: z.array(z.string()).optional(),
  }),
  output: HubSnapshotSchema,
});

export const commitWorkspaceRpc = defineRpc({
  name: "hub.commit_workspace",
  input: z.object({
    rootWorkspaceId: z.string().min(1),
    targetWorkspaceId: z.string().min(1),
    message: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    commitHash: z.string().nullable(),
    snapshot: HubSnapshotSchema,
  }),
});

export const integrateBranchRpc = defineRpc({
  name: "hub.integrate_branch",
  input: z.object({
    rootWorkspaceId: z.string().min(1),
    sourceWorkspaceId: z.string().min(1),
    archiveAfterMerge: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    snapshot: HubSnapshotSchema,
  }),
});

export const dispatchTrackRpc = defineRpc({
  name: "hub.dispatch_track",
  input: z.object({
    rootWorkspaceId: z.string().min(1),
    title: z.string().min(1),
    branch: z.string().min(1),
    prompt: z.string().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    agentId: z.string().nullable(),
    branch: z.string(),
    snapshot: HubSnapshotSchema,
  }),
});

export const openOrCreateCoordinatorRpc = defineRpc({
  name: "hub.open_coordinator",
  input: z.object({
    workspaceId: z.string().min(1),
    initialPrompt: z.string().optional(),
  }),
  output: z.object({
    agentId: z.string(),
    created: z.boolean(),
    snapshot: HubSnapshotSchema,
  }),
});

export const watchHubSubscription = defineSubscription({
  name: "hub.watch",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  event: HubSnapshotSchema,
});
