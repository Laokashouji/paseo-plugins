import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StoredHubStateSchema, type StoredHubState } from "../shared/schema";

const DEFAULT_BASE_DIR = path.join(os.homedir(), ".local", "state", "paseo-workspace-hub");

export function getHubStateBaseDir(): string {
  const override = process.env.PASEO_WORKSPACE_HUB_STATE_DIR?.trim();
  return override || DEFAULT_BASE_DIR;
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function getHubDir(rootWorkspaceId: string): string {
  return path.join(getHubStateBaseDir(), "hubs", sanitizeId(rootWorkspaceId));
}

function stateFilePath(rootWorkspaceId: string): string {
  return path.join(getHubDir(rootWorkspaceId), "state.json");
}

function briefFilePath(rootWorkspaceId: string): string {
  return path.join(getHubDir(rootWorkspaceId), "BRIEF.md");
}

function cwdIndexPath(): string {
  return path.join(getHubStateBaseDir(), "cwd-index.json");
}

export function createEmptyStoredHub(rootWorkspaceId: string): StoredHubState {
  return {
    version: 1,
    rootWorkspaceId,
    goal: "",
    integrationBranch: null,
    rules: [],
    sharedNotes: [],
    attachedWorkspaceIds: [],
    detachedWorkspaceIds: [],
    coordinatorAgentId: null,
    reportsByAgentId: {},
    updatedAt: new Date().toISOString(),
  };
}

// 原子写入避免并发读写产生半截 JSON
async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, content, "utf8");
  await rename(tempPath, filePath);
}

function renderBriefMarkdown(state: StoredHubState): string {
  const lines: string[] = [
    `# ${state.title?.trim() || state.rootWorkspaceId}`,
    "",
    `- Root Workspace: \`${state.rootWorkspaceId}\``,
    `- Integration Branch: ${state.integrationBranch ? `\`${state.integrationBranch}\`` : "（未指定）"}`,
    `- Updated At: ${state.updatedAt}`,
    "",
    "## 目标",
    "",
    state.goal.trim() || "（尚未填写主线目标）",
    "",
  ];
  if (state.rules.length > 0) {
    lines.push("## 协作约定", "");
    for (const rule of state.rules) lines.push(`- ${rule}`);
    lines.push("");
  }
  if (state.sharedNotes.length > 0) {
    lines.push("## 共享备忘", "");
    for (const note of state.sharedNotes) {
      lines.push(`- [${note.author}] ${note.text}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export async function readStoredHub(rootWorkspaceId: string): Promise<StoredHubState | null> {
  try {
    const raw = await readFile(stateFilePath(rootWorkspaceId), "utf8");
    const parsed = StoredHubStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listAllStoredHubs(): Promise<StoredHubState[]> {
  const hubsDir = path.join(getHubStateBaseDir(), "hubs");
  let names: string[];
  try {
    names = await readdir(hubsDir);
  } catch {
    return [];
  }
  const results: StoredHubState[] = [];
  for (const name of names) {
    try {
      const raw = await readFile(path.join(hubsDir, name, "state.json"), "utf8");
      const parsed = StoredHubStateSchema.safeParse(JSON.parse(raw));
      if (parsed.success) results.push(parsed.data);
    } catch {
      // 跳过损坏或临时目录
    }
  }
  return results;
}

export async function writeStoredHub(next: StoredHubState): Promise<StoredHubState> {
  const normalized: StoredHubState = {
    ...next,
    updatedAt: new Date().toISOString(),
  };
  await writeFileAtomic(stateFilePath(normalized.rootWorkspaceId), `${JSON.stringify(normalized, null, 2)}\n`);
  // 同步输出 BRIEF.md 方便独立 CLI 或 Paseo 外工具直接读取
  await writeFileAtomic(briefFilePath(normalized.rootWorkspaceId), renderBriefMarkdown(normalized));
  return normalized;
}

export async function mutateStoredHub(
  rootWorkspaceId: string,
  updater: (current: StoredHubState) => StoredHubState,
): Promise<StoredHubState> {
  const existing = (await readStoredHub(rootWorkspaceId)) ?? createEmptyStoredHub(rootWorkspaceId);
  return writeStoredHub(updater(existing));
}

// 维护目录到主线根 ID 的映射，供独立 CLI 在任意 worktree 内零参数定位主线
export async function updateCwdIndex(entries: Array<{ cwd: string; rootWorkspaceId: string }>): Promise<void> {
  if (entries.length === 0) return;
  let current: Record<string, string> = {};
  try {
    const raw = await readFile(cwdIndexPath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      current = parsed as Record<string, string>;
    }
  } catch {
    // 首次创建索引
  }
  let changed = false;
  for (const { cwd, rootWorkspaceId } of entries) {
    const normalized = path.resolve(cwd);
    if (current[normalized] !== rootWorkspaceId) {
      current[normalized] = rootWorkspaceId;
      changed = true;
    }
  }
  if (changed) {
    await writeFileAtomic(cwdIndexPath(), `${JSON.stringify(current, null, 2)}\n`);
  }
}
