import { defineAgentTool, type AgentToolDefinition, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { TrackStatusSchema } from "../shared/schema";
import { formatHubContextForAgent, type WorkspaceHubService } from "./hub-service";

export function createHubAgentTools(service: WorkspaceHubService): AgentToolDefinition[] {
  const hubGetContext = defineAgentTool({
    name: "hub_get_context",
    title: "Workspace Hub: Get context",
    description:
      "Read the current workspace hub's goal, target integration branch, shared notes, sibling tracks, overlapping dirty files, and git merge-tree conflict warnings. Call this before editing shared files or planning branch integration.",
    input: z.object({}),
    async execute(_input, { agent, paseo }) {
      if (!agent.workspaceId) {
        return { text: "当前对话未绑定到任何 Paseo Workspace。", isError: true };
      }
      const snapshot = await service.buildSnapshot(paseo, agent.workspaceId);
      return { text: formatHubContextForAgent(snapshot, agent.id) };
    },
  });

  const hubReadSibling = defineAgentTool({
    name: "hub_read_sibling",
    title: "Workspace Hub: Read sibling conversation",
    description:
      "Fetch the latest conclusion from a sibling conversation in the same workspace hub by its agentId (from hub_get_context).",
    input: z.object({
      agentId: z.string().min(1).describe("The sibling agentId obtained from hub_get_context"),
    }),
    async execute({ agentId }, { paseo }) {
      const result = await service.readSiblingConclusion(paseo, agentId);
      return { text: JSON.stringify(result, null, 2) };
    },
  });

  const hubUpdateTrack = defineAgentTool({
    name: "hub_update_track",
    title: "Workspace Hub: Update track progress",
    description:
      "Record a concise one-line progress update, status, deliverables, or a shared note for the current conversation in the workspace hub.",
    input: z.object({
      status: TrackStatusSchema.optional().describe("in_progress | needs_decision | blocked | done"),
      summary: z.string().optional().describe("One-line progress summary visible on the hub overview"),
      deliverables: z.array(z.string()).optional().describe("Key files, MR links, or doc links"),
      sharedNote: z.string().optional().describe("Optional shared decision visible to all sibling tracks"),
    }),
    async execute({ status, summary, deliverables, sharedNote }, { agent, paseo }) {
      if (!agent.workspaceId) {
        return { text: "当前对话未绑定到任何 Paseo Workspace。", isError: true };
      }
      await service.updateTrackReport(paseo, {
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        status,
        summary,
        deliverables,
      });
      if (sharedNote?.trim()) {
        await service.addNote(paseo, {
          workspaceId: agent.workspaceId,
          text: sharedNote.trim(),
          author: agent.title?.trim() || agent.id.slice(0, 7),
        });
      }
      return { text: "已更新当前支线进度并同步到主线总览。" };
    },
  });

  const hubDispatchTrack = defineAgentTool({
    name: "hub_dispatch_track",
    title: "Workspace Hub: Dispatch isolated sub-branch",
    description:
      "Create an isolated git worktree branched off the hub's integration branch, register it into this workspace hub, and start a new conversation for the sub-task.",
    input: z.object({
      title: z.string().min(1).describe("Short track title"),
      branch: z.string().min(1).describe("Short-lived branch name, e.g. feat/e2e-android-shard"),
      prompt: z.string().optional().describe("Initial task instructions for the dispatched conversation"),
    }),
    async execute({ title, branch, prompt }, { agent, paseo }) {
      if (!agent.workspaceId) {
        return { text: "当前对话未绑定到任何 Paseo Workspace。", isError: true };
      }
      const rootId = await service.resolveRootWorkspaceId(paseo, agent.workspaceId);
      const res = await service.dispatchTrack(paseo, {
        rootWorkspaceId: rootId,
        title,
        branch,
        prompt,
      });
      return {
        text: JSON.stringify(
          {
            ok: true,
            workspaceId: res.workspaceId,
            agentId: res.agentId,
            branch: res.branch,
          },
          null,
          2,
        ),
      };
    },
  });

  return [hubGetContext, hubReadSibling, hubUpdateTrack, hubDispatchTrack];
}

// 极轻挂载：只通过 Paseo 统一 MCP 通道下发 4 个工具，不往 System Prompt 硬塞动态大文本
export function attachHubTools(server: PluginServerContext, service: WorkspaceHubService): () => void {
  const tools = createHubAgentTools(service);
  return server.addHook("agent.open.before", async ({ request }) => {
    if (request.background || !request.workspaceId) return;
    return {
      ...request,
      tools: [...request.tools, ...tools],
    };
  });
}
