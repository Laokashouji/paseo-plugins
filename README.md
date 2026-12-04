# paseo-plugins

公网可用的 [Paseo](https://paseo.sh/) 插件合集，原版 Paseo 与 Paseo Fork 均可直接安装，无内网依赖。

## 收录插件

| 插件 | 目录 | 说明 | 安装命令 |
|---|---|---|---|
| **Workspace Hub · 主线协同** | `plugins/workspace-hub` | 将同一主线下的根 Workspace、子 Worktree 与多条对话收拢在主线总览与快速抽屉中，内置 `git merge-tree` 冲突预检 | `paseo plugin install git:https://github.com/Laokashouji/paseo-plugins.git:plugins/workspace-hub` |
| **号池聚合配额** | `plugins/pool-usage` | 聚合 Magpie、CLIProxyAPI 与 Sub2API 多账号额度与回血倒计时，接入 Paseo 原生配额面板 | `paseo plugin install git:https://github.com/Laokashouji/paseo-plugins.git:plugins/pool-usage` |
| **本轮时间线** | `plugins/paseo-trace` | 在回复底部提供时钟入口，支持按事件顺序与实际时间缩放查看本轮工具调用耗时与原始记录 | `paseo plugin install git:https://github.com/Laokashouji/paseo-plugins.git:plugins/paseo-trace` |

## 其它独立公开插件

- **每轮改动·检查点**（`turn-changes`）：`paseo plugin install laokashouji/turn-changes`（源码：[Laokashouji/paseo-turn-changes](https://github.com/Laokashouji/paseo-turn-changes)）
- **飞书外观插件**（`paseo-feishu-ui`）：`paseo plugin install laokashouji/feishu-ui`（源码：[Laokashouji/paseo-feishu-ui](https://github.com/Laokashouji/paseo-feishu-ui)）
- **飞书（外部开源版）**（`paseo-feishu`）：`paseo plugin install github:Laokashouji/paseo-feishu`（源码：[Laokashouji/paseo-feishu](https://github.com/Laokashouji/paseo-feishu)）
- **Paseo Fork（含内置 `session-archive` 一键对话归档）**：[Laokashouji/paseo](https://github.com/Laokashouji/paseo)
