#!/usr/bin/env node
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const BASE_DIR = process.env.PASEO_WORKSPACE_HUB_STATE_DIR?.trim() ||
  path.join(os.homedir(), ".local", "state", "paseo-workspace-hub");

function sanitizeId(id) {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function resolveRootIdFromCwd(cwd) {
  const indexFile = path.join(BASE_DIR, "cwd-index.json");
  let index = {};
  try {
    index = JSON.parse(await readFile(indexFile, "utf8"));
  } catch {
    return null;
  }
  const abs = path.resolve(cwd);
  if (index[abs]) return index[abs];
  // 向上匹配目录前缀，兼容从子目录执行 CLI
  let cur = abs;
  while (true) {
    if (index[cur]) return index[cur];
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function readState(rootId) {
  const file = path.join(BASE_DIR, "hubs", sanitizeId(rootId), "state.json");
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeState(rootId, next) {
  const dir = path.join(BASE_DIR, "hubs", sanitizeId(rootId));
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  next.updatedAt = new Date().toISOString();
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

const [, , cmd = "status", ...args] = process.argv;

if (cmd === "--help" || cmd === "-h") {
  console.log([
    "workspace-hub — 读取或更新当前目录所属 Paseo Workspace Hub 主线状态",
    "",
    "用法:",
    "  workspace-hub status [--cwd <dir>]        查看当前主线目标、集成分支、共享备忘与已汇报进度",
    "  workspace-hub brief  [--cwd <dir>]        打印人类可读 BRIEF.md",
    "  workspace-hub note <内容> [--author <名>]  向当前主线追加一条共享备忘",
  ].join("\n"));
  process.exit(0);
}

let cwd = process.cwd();
const cwdIdx = args.indexOf("--cwd");
if (cwdIdx !== -1 && args[cwdIdx + 1]) {
  cwd = args[cwdIdx + 1];
}

const rootId = await resolveRootIdFromCwd(cwd);
if (!rootId) {
  console.error(`未在 ${BASE_DIR}/cwd-index.json 中找到目录 ${cwd} 对应的工作主线。请先在 Paseo 中打开该 Workspace 的主线总览。`);
  process.exit(1);
}

if (cmd === "brief") {
  const briefPath = path.join(BASE_DIR, "hubs", sanitizeId(rootId), "BRIEF.md");
  console.log(await readFile(briefPath, "utf8"));
  process.exit(0);
}

if (cmd === "status") {
  const st = await readState(rootId);
  console.log(JSON.stringify({
    rootWorkspaceId: st.rootWorkspaceId,
    title: st.title ?? st.rootWorkspaceId,
    goal: st.goal,
    integrationBranch: st.integrationBranch,
    rules: st.rules,
    sharedNotes: st.sharedNotes,
    reports: Object.values(st.reportsByAgentId ?? {}),
    updatedAt: st.updatedAt,
  }, null, 2));
  process.exit(0);
}

if (cmd === "note") {
  const authorIdx = args.indexOf("--author");
  const author = authorIdx !== -1 && args[authorIdx + 1] ? args[authorIdx + 1] : "CLI";
  const textParts = args.filter((a, i) => {
    if (a === "--cwd" || a === "--author") return false;
    if (i > 0 && (args[i - 1] === "--cwd" || args[i - 1] === "--author")) return false;
    return true;
  });
  const text = textParts.join(" ").trim();
  if (!text) {
    console.error("请提供备忘内容，例如：workspace-hub note \"公共字段已统一\"");
    process.exit(1);
  }
  const st = await readState(rootId);
  st.sharedNotes = [
    ...(st.sharedNotes ?? []),
    {
      id: `note_${Date.now()}`,
      author,
      text,
      createdAt: new Date().toISOString(),
    },
  ];
  await writeState(rootId, st);
  console.log(`已写入共享备忘到主线 ${st.title ?? rootId}`);
  process.exit(0);
}

console.error(`未知命令：${cmd}，运行 workspace-hub --help 查看用法。`);
process.exit(1);
