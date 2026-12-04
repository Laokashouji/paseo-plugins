# Paseo Workspace Hub（主线协同插件）

将同一个工作主线下的根 Workspace、子 Worktree、游离相关分支与多条对话收拢到一个轻量协同视图中，采用 **B + C 组合形态**（置顶「主线总览」Tab + 顶栏「主线」快速下拉抽屉 + 主线统筹对话），不占右侧 Explorer 栏，不改 Paseo 核心代码。

## 核心能力

- **主线总览 Tab（`/hub` 或 Cmd+K）**：就地编辑一句话主线目标、设定**目标集成分支**、查看公共文件跨分支重叠提醒、4 列支线与汇合状态表、展开真实 `git merge-tree` 冲突文件、一键归入同项目游离分支、共享备忘、一键基于集成分支切出独立子分支。
- **右上角快速下拉抽屉**：不离开当前对话即可展开支线状态清单，一键触发提交/汇合/归入或切到总览与统筹对话。
- **4 个极轻对话互通工具（0 后台总结 Agent、0 轮询）**：
  - `hub_get_context`：实时读取主线目标、集成分支、共享备忘、兄弟支线目录、重叠文件与 `merge-tree` 冲突预警；
  - `hub_read_sibling`：按需拉取指定兄弟对话的最新结论；
  - `hub_update_track`：干活对话顺手同步一句进展、状态、产出物或共享备忘；
  - `hub_dispatch_track`：基于集成分支切出短命独立子 worktree 并启动新对话。
- **工具中立的外部状态 + 独立 CLI**：状态保存在 `~/.local/state/paseo-workspace-hub/`（含 `state.json` 与 `BRIEF.md`，绝不污染 Git 仓库），离开 Paseo 也可直接用 `node bin/workspace-hub.mjs status` 读取。

## 推荐的一句话全局约定

无需往 System Prompt 硬塞动态大文本，只需在你的全局指令里保留一句极简约定即可：

> 如果当前工作区所属主线可用 `hub_get_context` 工具，开工或修改公共文件前先调用它对齐目标集成分支与兄弟支线状态，完成阶段节点后顺手调用 `hub_update_track` 记录一句进展。

## 安装与本地开发

```bash
# 直接安装（无需克隆仓库）
paseo plugin install git:https://github.com/Laokashouji/paseo-plugins.git:plugins/workspace-hub

# 本地开发验证
npm install
npm run typecheck
npm test
```
