import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FileOverlap, IntegrationReadiness } from "../shared/schema";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 12_000;

interface GitExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

async function runGit(cwd: string, args: string[]): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : err.message ?? "",
    };
  }
}

export interface GitWorkspaceSnapshot {
  isGitRepo: boolean;
  branch: string | null;
  lastCommit: string | null;
  dirtyFiles: string[];
}

function parsePorcelainStatus(stdout: string): string[] {
  const files: string[] = [];
  for (const rawLine of stdout.split("\n")) {
    if (rawLine.length < 4) continue;
    let filePart = rawLine.slice(3).trim();
    const renameIdx = filePart.lastIndexOf(" -> ");
    if (renameIdx !== -1) filePart = filePart.slice(renameIdx + 4).trim();
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    if (filePart) files.push(filePart);
  }
  return Array.from(new Set(files)).sort();
}

export async function inspectGitWorkspace(cwd: string): Promise<GitWorkspaceSnapshot> {
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { isGitRepo: false, branch: null, lastCommit: null, dirtyFiles: [] };
  }

  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(cwd, ["branch", "--show-current"]),
    runGit(cwd, ["log", "-n", "1", "--oneline"]),
    runGit(cwd, ["status", "--porcelain=v1", "-uall"]),
  ]);

  let branch = branchRes.ok ? branchRes.stdout.trim() : "";
  if (!branch) {
    const shaRes = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
    branch = shaRes.ok && shaRes.stdout.trim() ? `HEAD@${shaRes.stdout.trim()}` : "";
  }

  return {
    isGitRepo: true,
    branch: branch || null,
    lastCommit: headRes.ok ? headRes.stdout.trim() || null : null,
    dirtyFiles: statusRes.ok ? parsePorcelainStatus(statusRes.stdout) : [],
  };
}

export interface BranchIntegrationPreview {
  ahead: number;
  behind: number;
  conflictFiles: string[];
}

// 解析 git merge-tree --write-tree --name-only 输出（第一行为 tree hash，冲突行在空行前）
export function parseMergeTreeConflicts(stdout: string, exitCode: number): string[] {
  if (exitCode === 0) return [];
  const lines = stdout.split("\n").map((line) => line.trim());
  const conflicts: string[] = [];
  // 第 0 行是合并树 OID，随后直到第一个空行之间为冲突文件路径列表
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) break;
    if (!line.startsWith("CONFLICT ") && !line.startsWith("Auto-merging ")) {
      conflicts.push(line);
    }
  }
  return Array.from(new Set(conflicts)).sort();
}

export async function inspectBranchAgainstTarget(
  cwd: string,
  sourceBranch: string | null,
  targetBranch: string | null,
): Promise<BranchIntegrationPreview> {
  if (!sourceBranch || !targetBranch || sourceBranch === targetBranch || sourceBranch.startsWith("HEAD@")) {
    return { ahead: 0, behind: 0, conflictFiles: [] };
  }

  const countRes = await runGit(cwd, ["rev-list", "--left-right", "--count", `${targetBranch}...${sourceBranch}`]);
  if (!countRes.ok) {
    return { ahead: 0, behind: 0, conflictFiles: [] };
  }

  const [behindRaw, aheadRaw] = countRes.stdout.trim().split(/\s+/);
  const behind = Number.parseInt(behindRaw ?? "0", 10) || 0;
  const ahead = Number.parseInt(aheadRaw ?? "0", 10) || 0;
  if (ahead === 0) {
    return { ahead: 0, behind, conflictFiles: [] };
  }

  // 使用无副作用的 git merge-tree 预演合并，绝不触碰工作区和索引
  const mergeRes = await runGit(cwd, ["merge-tree", "--write-tree", "--name-only", targetBranch, sourceBranch]);
  const conflictFiles = parseMergeTreeConflicts(mergeRes.stdout, mergeRes.code);
  return { ahead, behind, conflictFiles };
}

export function resolveIntegrationReadiness(input: {
  isRoot: boolean;
  isGitRepo: boolean;
  dirtyCount: number;
  rootDirtyCount: number;
  ahead: number;
  conflictCount: number;
}): { readiness: IntegrationReadiness; label: string } {
  if (!input.isGitRepo) {
    return { readiness: "non_git", label: "非 Git 目录" };
  }
  if (input.isRoot) {
    return {
      readiness: "root",
      label: input.dirtyCount > 0 ? `主线 · ${input.dirtyCount} 文件未提交` : "主线集成分支（干净）",
    };
  }
  const hasDirty = input.dirtyCount > 0;
  const hasConflict = input.conflictCount > 0;
  if (hasDirty && hasConflict) {
    return {
      readiness: "dirty_and_conflict",
      label: `${input.dirtyCount} 未提交 · ${input.conflictCount} 冲突`,
    };
  }
  if (hasDirty) {
    return { readiness: "dirty_worktree", label: `${input.dirtyCount} 文件未提交` };
  }
  if (input.ahead === 0) {
    return { readiness: "up_to_date", label: "无待汇合提交" };
  }
  if (hasConflict) {
    return { readiness: "conflict", label: `领先 ${input.ahead} · ${input.conflictCount} 冲突` };
  }
  if (input.rootDirtyCount > 0) {
    return { readiness: "blocked_by_root_dirty", label: `领先 ${input.ahead} · 待主工作区干净` };
  }
  return { readiness: "ready", label: `领先 ${input.ahead} · 可直接汇合` };
}

export function computeOverlappingFiles(
  members: Array<{ id: string; title: string; branch: string | null; dirtyFiles: string[] }>,
): FileOverlap[] {
  const byFile = new Map<string, Array<{ id: string; title: string; branch: string | null }>>();
  for (const member of members) {
    for (const file of member.dirtyFiles) {
      const list = byFile.get(file) ?? [];
      list.push({ id: member.id, title: member.title, branch: member.branch });
      byFile.set(file, list);
    }
  }
  return Array.from(byFile.entries())
    .filter(([, list]) => list.length > 1)
    .map(([file, workspaces]) => ({ file, workspaces }))
    .sort((a, b) => b.workspaces.length - a.workspaces.length || a.file.localeCompare(b.file));
}

export async function commitAllChanges(
  cwd: string,
  message: string,
): Promise<{ ok: boolean; message: string; commitHash: string | null }> {
  const snap = await inspectGitWorkspace(cwd);
  if (!snap.isGitRepo) {
    return { ok: false, message: "目标目录不是 Git 仓库，无法提交。", commitHash: null };
  }
  if (snap.dirtyFiles.length === 0) {
    return { ok: true, message: "工作区本来就是干净的，无需提交。", commitHash: null };
  }
  const addRes = await runGit(cwd, ["add", "-A"]);
  if (!addRes.ok) {
    return { ok: false, message: `暂存改动失败：${addRes.stderr.trim() || "未知错误"}`, commitHash: null };
  }
  const commitRes = await runGit(cwd, ["commit", "-m", message]);
  if (!commitRes.ok) {
    return {
      ok: false,
      message: `提交失败：${commitRes.stderr.trim() || commitRes.stdout.trim() || "未知错误"}`,
      commitHash: null,
    };
  }
  const hashRes = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
  const commitHash = hashRes.ok ? hashRes.stdout.trim() || null : null;
  return {
    ok: true,
    message: `已提交 ${snap.dirtyFiles.length} 个改动文件（${commitHash ?? "HEAD"}）。`,
    commitHash,
  };
}

export async function mergeBranchIntoTarget(input: {
  targetCwd: string;
  targetBranch: string;
  sourceCwd: string;
  sourceBranch: string;
}): Promise<{ ok: boolean; message: string }> {
  const [targetGit, sourceGit] = await Promise.all([
    inspectGitWorkspace(input.targetCwd),
    inspectGitWorkspace(input.sourceCwd),
  ]);

  if (!targetGit.isGitRepo || !sourceGit.isGitRepo) {
    return { ok: false, message: "目标或源工作区不是 Git 仓库，无法汇合。" };
  }
  if (targetGit.branch !== input.targetBranch) {
    return {
      ok: false,
      message: `拦截汇合：主工作区当前在分支 ${targetGit.branch ?? "未知"}，与目标集成分支 ${input.targetBranch} 不一致。`,
    };
  }
  if (targetGit.dirtyFiles.length > 0) {
    return {
      ok: false,
      message: `拦截汇合：主工作区仍有 ${targetGit.dirtyFiles.length} 个未提交改动，请先提交或清理后再汇合子分支。`,
    };
  }
  if (sourceGit.dirtyFiles.length > 0) {
    return {
      ok: false,
      message: `拦截汇合：子分支 ${input.sourceBranch} 仍有 ${sourceGit.dirtyFiles.length} 个未提交改动，请先提交子分支改动。`,
    };
  }

  const preview = await inspectBranchAgainstTarget(input.targetCwd, input.sourceBranch, input.targetBranch);
  if (preview.ahead === 0) {
    return { ok: true, message: `${input.sourceBranch} 已经包含在 ${input.targetBranch} 中，无需重复汇合。` };
  }
  if (preview.conflictFiles.length > 0) {
    return {
      ok: false,
      message: `拦截自动汇合：git merge-tree 预检发现 ${preview.conflictFiles.length} 个冲突文件（${preview.conflictFiles.slice(0, 3).join("、")}${preview.conflictFiles.length > 3 ? "等" : ""}），请切到主线统筹对话定向解冲突。`,
    };
  }

  const mergeRes = await runGit(input.targetCwd, [
    "merge",
    "--no-edit",
    "-m",
    `merge(workspace-hub): 汇合 ${input.sourceBranch} 到 ${input.targetBranch}`,
    input.sourceBranch,
  ]);

  if (!mergeRes.ok) {
    // 异常失败时立即中止合并，保证主工作区不被半截状态污染
    await runGit(input.targetCwd, ["merge", "--abort"]);
    return {
      ok: false,
      message: `合并未完成并已回滚：${mergeRes.stderr.trim() || mergeRes.stdout.trim() || "未知错误"}`,
    };
  }

  return {
    ok: true,
    message: `已将 ${input.sourceBranch}（+${preview.ahead} commits）安全汇合到 ${input.targetBranch}。`,
  };
}
