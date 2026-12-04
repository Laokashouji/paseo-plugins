# 号池聚合配额（`pool-usage`）

Paseo 多号池订阅配额与余额聚合插件，统一汇聚 **Magpie**、**CLIProxyAPI Hub** 与 **Sub2API** 的多账号限额，直接接入 Paseo 原生配额面板并提供分段式号池看板。

## 核心特性

1. **Paseo 原生配额面板接入**：通过 `registerUsageSource` 将各厂商号池汇总为单张聚合卡（并支持可选展开单账号明细），可钉选到 Paseo 侧边栏。
2. **分段式多账号配额看板**：按供应商和窗口（5 小时 / 7 天 / 每日 / 每月）展示每个账号的剩余进度段、最早回血倒计时与恢复量预估。
3. **跨源去重与周耗尽归零规则**：同一账号在多个来源中只计算一次；若账号 7 天周配额已耗尽，其对 5 小时池的有效贡献自动计为 0%。
4. **Codex 重置券兑换（CLIProxyAPI）**：展示可用 Reset Credits，二次确认后幂等兑换并自动清除 Hub 冷却状态。
5. **凭证安全与防封禁保护**：所有密钥仅以 `0600` 权限落盘于 `~/.paseo/plugin-data/pool-usage/config.json`，UI 不回传明文；CLIProxyAPI 遇到 HTTP 401/403 立即熔断当前轮次请求，防止触发封禁。

## 安装与本地验证

```bash
# 直接安装（无需克隆仓库）
paseo plugin install git:https://github.com/Laokashouji/paseo-plugins.git:plugins/pool-usage

# 本地开发验证
npm install
npm run typecheck
npm test
```
