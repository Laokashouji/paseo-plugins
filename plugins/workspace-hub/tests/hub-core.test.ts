import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  commitAllChanges,
  computeOverlappingFiles,
  inspectBranchAgainstTarget,
  inspectGitWorkspace,
  mergeBranchIntoTarget,
  resolveIntegrationReadiness,
} from "../server/git";
import { mutateStoredHub, readStoredHub } from "../server/store";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

test("Git engine: merge-tree conflict detection, guarded merge, and clean integration", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ws-hub-git-test-"));
  const repoDir = path.join(tmpDir, "main-wt");
  const cleanWtDir = path.join(tmpDir, "clean-wt");
  const conflictWtDir = path.join(tmpDir, "conflict-wt");

  try {
    execFileSync("mkdir", ["-p", repoDir]);
    git(repoDir, "init", "-b", "feat/integration");
    writeFileSync(path.join(repoDir, "shared.txt"), "line1\nline2\n");
    writeFileSync(path.join(repoDir, "only-a.txt"), "base\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", "init");

    // 切出两条子 worktree：一条改独立文件（可无冲突汇合），一条改同名同位置（真实冲突）
    git(repoDir, "worktree", "add", "-b", "feat/clean-sub", cleanWtDir, "feat/integration");
    git(repoDir, "worktree", "add", "-b", "feat/conflict-sub", conflictWtDir, "feat/integration");

    // 主分支前进一个提交并改 shared.txt
    writeFileSync(path.join(repoDir, "shared.txt"), "main-edit\nline2\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", "main change shared");

    // 冲突子分支也改 shared.txt 第一行
    writeFileSync(path.join(conflictWtDir, "shared.txt"), "sub-conflict-edit\nline2\n");
    git(conflictWtDir, "add", "-A");
    git(conflictWtDir, "commit", "-m", "sub conflict change");

    // 干净子分支改新文件
    writeFileSync(path.join(cleanWtDir, "feature-clean.txt"), "ok\n");

    // 1. 验证未提交检测与重叠矩阵
    writeFileSync(path.join(repoDir, "overlap.py"), "root dirty\n");
    writeFileSync(path.join(cleanWtDir, "overlap.py"), "sub dirty\n");
    const rootSnap = await inspectGitWorkspace(repoDir);
    const cleanSnap = await inspectGitWorkspace(cleanWtDir);
    assert.equal(rootSnap.branch, "feat/integration");
    assert.deepEqual(rootSnap.dirtyFiles, ["overlap.py"]);

    const overlaps = computeOverlappingFiles([
      { id: "r", title: "root", branch: rootSnap.branch, dirtyFiles: rootSnap.dirtyFiles },
      { id: "c", title: "clean", branch: cleanSnap.branch, dirtyFiles: cleanSnap.dirtyFiles },
    ]);
    assert.equal(overlaps.length, 1);
    assert.equal(overlaps[0].file, "overlap.py");

    // 2. 验证 git merge-tree 无副作用检测真实冲突
    const conflictPreview = await inspectBranchAgainstTarget(conflictWtDir, "feat/conflict-sub", "feat/integration");
    assert.equal(conflictPreview.ahead, 1);
    assert.equal(conflictPreview.behind, 1);
    assert.deepEqual(conflictPreview.conflictFiles, ["shared.txt"]);

    // 3. 主工作区脏时拦截汇合
    rmSync(path.join(cleanWtDir, "overlap.py"));
    const commitSub = await commitAllChanges(cleanWtDir, "feat: add clean file");
    assert.equal(commitSub.ok, true);

    const blockedMerge = await mergeBranchIntoTarget({
      targetCwd: repoDir,
      targetBranch: "feat/integration",
      sourceCwd: cleanWtDir,
      sourceBranch: "feat/clean-sub",
    });
    assert.equal(blockedMerge.ok, false);
    assert.match(blockedMerge.message, /未提交改动/);

    // 4. 提交主工作区后再汇合干净子分支成功
    const commitRoot = await commitAllChanges(repoDir, "chore: commit root");
    assert.equal(commitRoot.ok, true);

    const okMerge = await mergeBranchIntoTarget({
      targetCwd: repoDir,
      targetBranch: "feat/integration",
      sourceCwd: cleanWtDir,
      sourceBranch: "feat/clean-sub",
    });
    assert.equal(okMerge.ok, true);
    assert.equal(readFileSync(path.join(repoDir, "feature-clean.txt"), "utf8"), "ok\n");

    // 5. 冲突子分支汇合必须被拦截且不污染主工作区
    const blockedConflict = await mergeBranchIntoTarget({
      targetCwd: repoDir,
      targetBranch: "feat/integration",
      sourceCwd: conflictWtDir,
      sourceBranch: "feat/conflict-sub",
    });
    assert.equal(blockedConflict.ok, false);
    assert.match(blockedConflict.message, /冲突/);
    const rootAfterConflict = await inspectGitWorkspace(repoDir);
    assert.equal(rootAfterConflict.dirtyFiles.length, 0);

    // 6. Readiness 分级校验
    const rCombined = resolveIntegrationReadiness({
      isRoot: false,
      isGitRepo: true,
      dirtyCount: 2,
      rootDirtyCount: 0,
      ahead: 3,
      conflictCount: 1,
    });
    assert.equal(rCombined.readiness, "dirty_and_conflict");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Store: atomic write and BRIEF.md mirror without polluting git repo", async () => {
  const tmpState = mkdtempSync(path.join(os.tmpdir(), "ws-hub-state-"));
  const prev = process.env.PASEO_WORKSPACE_HUB_STATE_DIR;
  process.env.PASEO_WORKSPACE_HUB_STATE_DIR = tmpState;
  try {
    await mutateStoredHub("wks_demo_root", (cur) => ({
      ...cur,
      title: "【E2E】改进",
      goal: "汇合所有 E2E 支线到同一条分支",
      integrationBranch: "feat/e2e-serial-speedup",
    }));
    const loaded = await readStoredHub("wks_demo_root");
    assert.ok(loaded);
    assert.equal(loaded.goal, "汇合所有 E2E 支线到同一条分支");
    const brief = readFileSync(path.join(tmpState, "hubs", "wks_demo_root", "BRIEF.md"), "utf8");
    assert.match(brief, /feat\/e2e-serial-speedup/);
  } finally {
    if (prev === undefined) delete process.env.PASEO_WORKSPACE_HUB_STATE_DIR;
    else process.env.PASEO_WORKSPACE_HUB_STATE_DIR = prev;
    rmSync(tmpState, { recursive: true, force: true });
  }
});
