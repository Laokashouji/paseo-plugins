import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { aggregatePools, classifyAccountError, deduplicateAccounts, maskIdentity } from "../shared/aggregate";
import type { PoolAccountReading } from "../shared/contracts";
import {
  consumeCliproxyResetCredit,
  creditRedeemRequestId,
  readCliproxyHubQuotas,
} from "../server/adapters/cliproxyapi";
import { readMagpieQuotas } from "../server/adapters/magpie";
import { readSub2ApiQuotas } from "../server/adapters/sub2api";
import { PoolUsageService, poolToUsageReport } from "../server/service";
import { PoolConfigStore } from "../server/store";

const NOW_MS = Date.parse("2026-11-22T00:00:00Z");

test("maskIdentity 脱敏邮箱与长标识，保留前缀域名便于辨认", () => {
  assert.equal(maskIdentity("laokashouji@gmail.com"), "la***@gmail.com");
  assert.equal(maskIdentity("a@b.co"), "a***@b.co");
  assert.equal(maskIdentity("acct_123456789"), "acc***89");
});

test("aggregatePools 跨来源去重、应用周配额耗尽归零规则、按最早回血排序并估算恢复量", () => {
  const accounts: PoolAccountReading[] = [
    // 同一个账号同时出现在 Magpie 和 CLIProxyAPI，只计 1 次
    {
      key: "magpie_a1",
      fingerprint: "fp-same",
      sourceKind: "magpie",
      sourceId: "magpie",
      sourceName: "Magpie 网关",
      sourceAccountId: "a1",
      providerId: "codex",
      providerLabel: "Codex 号池",
      displayName: "al***@example.com",
      planLabel: "ChatGPT Plus",
      checkedAt: "2026-11-22T00:00:00Z",
      lastServedAt: null,
      stale: false,
      error: null,
      windows: [
        { id: "five_hour", label: "5 小时", shortLabel: "5h", poolGroup: null, tier: "session", usedPct: 20, remainingPct: 80, resetsAt: "2026-11-22T03:00:00Z" },
        { id: "weekly", label: "7 天", shortLabel: "7d", poolGroup: null, tier: "weekly", usedPct: 30, remainingPct: 70, resetsAt: "2026-11-27T00:00:00Z" },
      ],
      balances: [],
      resetCredits: null,
      canRedeemResetCredit: false,
    },
    {
      key: "cpa_a1",
      fingerprint: "fp-same",
      sourceKind: "cliproxyapi",
      sourceId: "hub-1",
      sourceName: "主号池 CPA",
      sourceAccountId: "codex-1.json",
      providerId: "codex",
      providerLabel: "Codex 号池",
      displayName: "al***@example.com",
      planLabel: "ChatGPT Plus",
      checkedAt: "2026-11-22T00:00:05Z",
      lastServedAt: null,
      stale: false,
      error: null,
      windows: [
        { id: "five_hour", label: "5 小时", shortLabel: "5h", poolGroup: null, tier: "session", usedPct: 20, remainingPct: 80, resetsAt: "2026-11-22T03:00:00Z" },
        { id: "weekly", label: "7 天", shortLabel: "7d", poolGroup: null, tier: "weekly", usedPct: 30, remainingPct: 70, resetsAt: "2026-11-27T00:00:00Z" },
      ],
      balances: [],
      resetCredits: { availableCount: 2, nextCreditId: "crd_1", nextExpiresAt: "2026-11-30T00:00:00Z" },
      canRedeemResetCredit: true,
    },
    // 第二个账号：5h 还剩 60%，但 7d 周配额已 0% 耗尽 → 5h 有效贡献应归零！
    {
      key: "cpa_a2",
      fingerprint: "fp-second",
      sourceKind: "cliproxyapi",
      sourceId: "hub-1",
      sourceName: "主号池 CPA",
      sourceAccountId: "codex-2.json",
      providerId: "codex",
      providerLabel: "Codex 号池",
      displayName: "bo***@example.com",
      planLabel: "ChatGPT Pro",
      checkedAt: "2026-11-22T00:00:05Z",
      lastServedAt: null,
      stale: false,
      error: null,
      windows: [
        { id: "five_hour", label: "5 小时", shortLabel: "5h", poolGroup: null, tier: "session", usedPct: 40, remainingPct: 60, resetsAt: "2026-11-22T01:00:00Z" },
        { id: "weekly", label: "7 天", shortLabel: "7d", poolGroup: null, tier: "weekly", usedPct: 100, remainingPct: 0, resetsAt: "2026-11-24T00:00:00Z" },
      ],
      balances: [],
      resetCredits: null,
      canRedeemResetCredit: false,
    },
  ];

  const deduped = deduplicateAccounts(accounts);
  assert.equal(deduped.length, 2);
  assert.match(deduped[0].sourceName, /主号池 CPA \+ Magpie 网关/);

  const pools = aggregatePools(accounts, NOW_MS);
  assert.equal(pools.length, 1);
  const codex = pools[0];
  assert.equal(codex.accountCount, 2);
  assert.equal(codex.totalResetCredits, 2);

  const fiveHour = codex.windows.find((w) => w.id === "five_hour")!;
  // (80 + 0) / 2 = 40%
  assert.equal(fiveHour.pooledRemainingPct, 40);
  assert.equal(fiveHour.activeAccounts, 1);
  // a1 在 03:00 重置，a2 因周耗尽要等到 11-24 00:00 → a1 排第一位
  assert.equal(fiveHour.segments[0].displayName, "al***@example.com");
  assert.equal(fiveHour.segments[1].blockedByWeekly, true);
  assert.equal(fiveHour.segments[1].effectiveRemainingPct, 0);
  assert.equal(fiveHour.nextResetAt, "2026-11-22T03:00:00Z");
  // a1 恢复 20%，占 2 账号池的 10%
  assert.equal(fiveHour.nextResetGainPct, 10);
});

test("Magpie 适配器读取实时 /v1/magpie/quotas 并在网关不可达时优雅回退本地离线缓存", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-magpie-"));
  try {
    await writeFile(path.join(dir, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:3425" }));
    await writeFile(
      path.join(dir, "quotas.json"),
      JSON.stringify({
        "alice@example.com": {
          at: "2026-11-21T12:00:00Z",
          quota: {
            provider: "antigravity",
            plan: "Google AI Ultra",
            user: "alice@example.com",
            windows: [{ name: "Gemini · 7 days", used: 40, resetsAt: "2026-11-27T00:00:00Z", pool: "Gemini" }],
          },
        },
      }),
    );

    // 1. 实时网关 200
    const live = await readMagpieQuotas(
      { enabled: true, url: "", allowOfflineCache: true, apiKey: "" },
      {
        magpieConfigDir: dir,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: [
                {
                  provider: "agy-cli",
                  user: "alice@example.com",
                  windows: [
                    { name: "Gemini · 5 hours", used: 10, remaining: 90, resetsAt: "2026-11-22T04:00:00Z", pool: "Gemini" },
                    { name: "Gemini · 7 days", used: 25, remaining: 75, resetsAt: "2026-11-27T00:00:00Z", pool: "Gemini" },
                  ],
                  readAt: "2026-11-22T00:00:00Z",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
    );
    assert.equal(live.status.status, "ok");
    assert.equal(live.accounts.length, 1);
    assert.equal(live.accounts[0].providerId, "antigravity");
    assert.equal(live.accounts[0].displayName, "al***@example.com");
    assert.equal(live.accounts[0].windows.length, 2);

    // 2. 网关不可达时回退 quotas.json 离线缓存
    const fallback = await readMagpieQuotas(
      { enabled: true, url: "", allowOfflineCache: true, apiKey: "" },
      {
        magpieConfigDir: dir,
        fetchImpl: async () => {
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        },
      },
    );
    assert.equal(fallback.status.status, "cached");
    assert.equal(fallback.accounts.length, 1);
    assert.equal(fallback.accounts[0].stale, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLIProxyAPI 适配器支持 Codex/Claude 探测、401 熔断防封禁以及 UUIDv5 重置券兑换与清除冷却", async () => {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });

    if (url.endsWith("/v0/management/auth-files")) {
      return new Response(
        JSON.stringify({
          files: [
            {
              id: "codex-main.json",
              auth_index: "idx_codex",
              provider: "codex",
              email: "codex@example.com",
              id_token: { chatgpt_account_id: "acct_99", chatgpt_plan_type: "plus" },
            },
            {
              id: "claude-main.json",
              auth_index: "idx_claude",
              provider: "claude",
              email: "claude@example.com",
            },
            { id: "disabled.json", auth_index: "idx_off", provider: "codex", disabled: true },
          ],
        }),
        { status: 200 },
      );
    }

    if (url.endsWith("/v0/management/api-call")) {
      const target = (body as { url: string }).url;
      if (target.endsWith("/wham/usage")) {
        return new Response(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              plan_type: "plus",
              rate_limit: {
                primary_window: { used_percent: 35, reset_at: 1795320000, limit_window_seconds: 18000 },
                secondary_window: { used_percent: 50, reset_at: 1795800000, limit_window_seconds: 604800 },
              },
            }),
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/rate-limit-reset-credits")) {
        return new Response(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              credits: [
                { id: "cred_abc", status: "available", reset_type: "codex_rate_limits", expires_at: "2030-01-01T00:00:00Z" },
              ],
            }),
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/rate-limit-reset-credits/consume")) {
        return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ code: "reset" }) }), { status: 200 });
      }
      if (target.includes("api.anthropic.com/api/oauth/usage")) {
        return new Response(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              five_hour: { utilization: 12, resets_at: "2026-11-22T05:00:00Z" },
              seven_day: { utilization: 40, resets_at: "2026-11-28T00:00:00Z" },
              extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250 },
            }),
          }),
          { status: 200 },
        );
      }
    }

    if (url.endsWith("/v0/management/reset-quota")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const hub = {
    id: "hub-1",
    name: "测试 CPA",
    url: "http://127.0.0.1:8317/management.html",
    enabled: true,
    managementKey: "secret-key-1234",
  };

  const result = await readCliproxyHubQuotas(hub, { fetchImpl: fakeFetch });
  assert.equal(result.status.status, "ok");
  assert.equal(result.accounts.length, 2);

  const codex = result.accounts.find((a) => a.providerId === "codex")!;
  assert.equal(codex.planLabel, "ChatGPT Plus");
  assert.equal(codex.resetCredits?.availableCount, 1);
  assert.equal(codex.resetCredits?.nextCreditId, "cred_abc");
  assert.equal(codex.canRedeemResetCredit, true);

  const claude = result.accounts.find((a) => a.providerId === "claude")!;
  assert.equal(claude.windows.length, 2);
  assert.equal(claude.balances[0].used, 12.5);
  assert.equal(claude.balances[0].limit, 50);

  // UUIDv5 幂等请求编号 + 重置券兑换 + reset-quota 冷却清除
  assert.equal(creditRedeemRequestId("acct_99", "cred_abc"), creditRedeemRequestId("acct_99", "cred_abc"));
  const redeemed = await consumeCliproxyResetCredit(hub, "codex-main.json", "cred_abc", { fetchImpl: fakeFetch });
  assert.equal(redeemed.outcome, "reset");
  assert.equal(redeemed.warning, null);
  assert.ok(calls.some((c) => c.url.endsWith("/v0/management/reset-quota")));

  // 401 时立即中止，仅发出 1 次请求，不泄露密钥
  let badCalls = 0;
  const unauth = await readCliproxyHubQuotas(hub, {
    fetchImpl: async () => {
      badCalls++;
      return new Response(JSON.stringify({ error: "invalid management key" }), { status: 401 });
    },
  });
  assert.equal(badCalls, 1);
  assert.equal(unauth.status.status, "error");
  assert.match(unauth.status.message ?? "", /401/);
  assert.equal((unauth.status.message ?? "").includes("secret-key-1234"), false);
});

test("Sub2API 适配器支持登录与订阅额度/美元余额读取", async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/v1/auth/login")) {
      return new Response(JSON.stringify({ data: { access_token: "jwt-token-xyz" } }), { status: 200 });
    }
    if (url.endsWith("/api/v1/subscriptions/summary")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 7,
              group_id: 3,
              group_name: "claude-max-20x",
              status: "active",
              daily_used_usd: 15,
              daily_limit_usd: 50,
              monthly_used_usd: 120,
              monthly_limit_usd: 400,
              expires_at: "2026-12-01T00:00:00Z",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/api/v1/auth/me")) {
      return new Response(JSON.stringify({ data: { email: "dev@example.com", balance: 42.5 } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const res = await readSub2ApiQuotas(
    {
      id: "s2a-1",
      name: "团队 Sub2API",
      url: "http://sub2api.example.com:28080",
      email: "dev@example.com",
      enabled: true,
      token: "",
      password: "secret-password",
    },
    { fetchImpl: fakeFetch },
  );
  assert.equal(res.status.status, "ok");
  assert.equal(res.accounts.length, 1);
  assert.equal(res.accounts[0].providerLabel, "Sub2API · claude-max-20x");
  assert.equal(res.accounts[0].windows.find((w) => w.id === "daily")?.usedPct, 30);
  assert.equal(res.accounts[0].balances.some((b) => b.remaining === 42.5 && b.unit === "usd"), true);
});

test("PoolUsageService 生成符合 Paseo 原生 UsageSource 契约的账号键与报告，且公开配置绝不泄露明文密钥", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-service-"));
  try {
    const store = new PoolConfigStore(dir);
    const service = new PoolUsageService(store, {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v1/magpie/quotas")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  provider: "codex",
                  user: "user1@example.com",
                  windows: [
                    { name: "5 hours", used: 25, remaining: 75, resetsAt: "2026-11-22T05:00:00Z" },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
      magpieConfigDir: dir,
    });

    await service.upsertHub({
      name: "私有 Hub",
      url: "http://10.0.0.1:8317",
      enabled: false,
      managementKey: "super-secret-management-key-9876",
    });

    const pub = await service.readPublicConfig();
    assert.equal(pub.hubs.length, 1);
    assert.equal(pub.hubs[0].hasManagementKey, true);
    assert.equal(pub.hubs[0].keyHint, "****9876");
    assert.equal(JSON.stringify(pub).includes("super-secret"), false);

    const accounts = await service.discoverSummaryUsageAccounts();
    assert.equal(accounts.length, 1);
    assert.match(accounts[0].key, /^[A-Za-z0-9._-]{1,128}$/);
    const report = await service.fetchSummaryUsageReport("codex");
    assert.equal(report.status, "available");
    if (report.status === "available") {
      assert.equal(report.windows.length, 1);
      assert.equal(report.windows[0].usedPct, 25);
      assert.equal(report.windows[0].summary, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PoolUsageService 刷新策略默认 on_open，并正确支持 manual / on_open / interval", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-refresh-"));
  try {
    let nowMs = Date.parse("2026-12-04T08:00:00Z");
    let fetchCount = 0;
    const store = new PoolConfigStore(dir);
    const service = new PoolUsageService(store, {
      now: () => nowMs,
      magpieConfigDir: dir,
      fetchImpl: async () => {
        fetchCount++;
        return new Response(
          JSON.stringify({
            data: [
              {
                provider: "codex",
                user: "user@example.com",
                windows: [{ name: "7 days", used: 10 * fetchCount, remaining: 100 - 10 * fetchCount }],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    // 默认策略为 on_open（打开面板时刷新），默认间隔 300s，默认隐藏侧边栏独立入口
    const initialCfg = await service.readPublicConfig();
    assert.equal(initialCfg.preferences.refreshMode, "on_open");
    assert.equal(initialCfg.preferences.refreshIntervalSeconds, 300);
    assert.equal(initialCfg.preferences.showSidebarEntry, false);

    // 1. 切换为 manual（仅手动）且尚无缓存：cachedOnly 和原生 UsageSource 都不应触发上游请求
    await service.savePreferences({
      ...initialCfg.preferences,
      refreshMode: "manual",
    });
    const emptySnap = await service.snapshot({ cachedOnly: true });
    assert.equal(emptySnap.fetched, false);
    assert.equal(fetchCount, 0);
    const manualAccounts = await service.discoverSummaryUsageAccounts();
    assert.equal(manualAccounts.length, 0);
    assert.equal(fetchCount, 0);

    // 手动 force 刷新后写入缓存，后续 cachedOnly 和原生 UsageSource 直接读缓存不重打上游
    const forced = await service.snapshot({ force: true });
    assert.equal(forced.fetched, true);
    assert.equal(fetchCount, 1);
    nowMs += 600_000;
    const cachedAfterLongTime = await service.snapshot({ cachedOnly: true });
    assert.equal(cachedAfterLongTime.fetched, true);
    assert.equal(cachedAfterLongTime.totalAccounts, 1);
    assert.equal(fetchCount, 1);
    const accountsAfterManual = await service.discoverSummaryUsageAccounts();
    assert.equal(accountsAfterManual.length, 1);
    assert.equal(fetchCount, 1);

    // 2. 切换为 on_open：10 秒内防抖复用缓存，超过 10 秒再次打开面板会拉取最新数据；但原生 UsageSource 复用缓存
    await service.savePreferences({
      ...initialCfg.preferences,
      refreshMode: "on_open",
    });
    await service.snapshot({ force: true }); // fetchCount = 2
    assert.equal(fetchCount, 2);
    nowMs += 5_000;
    await service.snapshot({ force: false });
    assert.equal(fetchCount, 2);
    nowMs += 10_000; // 距上次 15s > 10s
    // 原生配额源继续复用缓存不打上游
    await service.discoverSummaryUsageAccounts();
    assert.equal(fetchCount, 2);
    // 打开面板拉取会刷新
    await service.snapshot({ force: false });
    assert.equal(fetchCount, 3);
    // 超过 10s 防抖后，在原生配额弹窗点刷新（触发 fetch）也能刷新最新数据
    nowMs += 15_000;
    await service.fetchSummaryUsageReport("codex");
    assert.equal(fetchCount, 4);

    // 3. 切换为 interval（如 120 秒）：间隔内命中缓存，到达间隔后自动刷新
    await service.savePreferences({
      ...initialCfg.preferences,
      refreshMode: "interval",
      refreshIntervalSeconds: 120,
    });
    nowMs += 60_000;
    await service.snapshot({ force: false });
    assert.equal(fetchCount, 4);
    nowMs += 60_000; // 距上次 120s
    await service.snapshot({ force: false });
    assert.equal(fetchCount, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Magpie 适配器兼容 resets 对象格式，且错误分类能区分 agy 路由正常但 /usage 被拒场景", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-magpie-resets-"));
  try {
    const res = await readMagpieQuotas(
      { enabled: true, url: "http://127.0.0.1:3425", allowOfflineCache: false, apiKey: "" },
      {
        magpieConfigDir: dir,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: [
                {
                  provider: "codex",
                  plan: "pro",
                  user: "demo@example.com",
                  windows: [{ name: "7 days", used: 33, remaining: 67 }],
                  resets: {
                    count: 1,
                    until: "2026-12-26T06:12:49.597279Z",
                    each: [
                      {
                        id: "RateLimitResetCredit_abc",
                        until: "2026-12-26T06:12:49.597279Z",
                      },
                    ],
                  },
                },
                {
                  provider: "agy-cli",
                  user: "agy@example.com",
                  windows: [],
                  error:
                    "agy reports that this account is not eligible for Antigravity. magpie asks agy again in 10 minutes.",
                  lastServedAt: "2026-12-04T07:36:32.660251655Z",
                },
              ],
            }),
            { status: 200 },
          ),
      },
    );

    const codex = res.accounts.find((a) => a.providerId === "codex")!;
    assert.equal(codex.resetCredits?.availableCount, 1);
    assert.equal(codex.resetCredits?.nextCreditId, "RateLimitResetCredit_abc");
    assert.equal(codex.resetCredits?.nextExpiresAt, "2026-12-26T06:12:49.597Z");

    const agy = res.accounts.find((a) => a.providerId === "antigravity")!;
    const classified = classifyAccountError(agy.error, {
      providerId: agy.providerId,
      lastServedAt: agy.lastServedAt,
    });
    assert.equal(classified?.kind, "cli_usage_refused_while_serving");
    assert.match(classified?.label ?? "", /路由正常/);

    // 没有 lastServedAt 时归类为普通无资格
    const withoutServing = classifyAccountError(agy.error, {
      providerId: "antigravity",
      lastServedAt: null,
    });
    assert.equal(withoutServing?.kind, "not_eligible");

    // 原生配额报告应直接透出具体分类与原文
    const pools = aggregatePools(res.accounts, NOW_MS);
    const agyPool = pools.find((p) => p.providerId === "antigravity")!;
    const report = poolToUsageReport(agyPool);
    assert.equal(report.status, "unavailable");
    if (report.status === "unavailable" && report.problem.kind === "no_quota") {
      assert.match(report.problem.detail, /路由正常（额度查询受限）/);
      assert.match(report.problem.detail, /not eligible for Antigravity/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("按来源分卡（Magpie / CLIProxyAPI / Sub2API）：同一来源合为一张卡且去掉数据来源行，跨来源同名账号互不吞并", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-by-source-"));
  try {
    const store = new PoolConfigStore(dir);
    const service = new PoolUsageService(store, {
      magpieConfigDir: dir,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes("/v1/magpie/quotas")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  provider: "codex",
                  plan: "pro",
                  user: "same@example.com",
                  windows: [{ name: "7 days", used: 36, remaining: 64, resetsAt: "2026-12-10T15:27:38+08:00" }],
                  resets: { count: 1, until: "2026-12-26T06:12:49Z" },
                },
                {
                  provider: "agy-cli",
                  user: "agy@example.com",
                  windows: [],
                  error: "agy reports that this account is not eligible for Antigravity. magpie asks agy again in 10 minutes.",
                  lastServedAt: "2026-12-04T07:36:32Z",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v0/management/auth-files")) {
          return new Response(
            JSON.stringify({
              files: [
                {
                  id: "codex-same.json",
                  auth_index: "idx_1",
                  provider: "codex",
                  email: "same@example.com",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v0/management/api-call")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { url?: string };
          if (body.url?.endsWith("/wham/usage")) {
            return new Response(
              JSON.stringify({
                status_code: 200,
                body: JSON.stringify({
                  plan_type: "pro",
                  rate_limit: {
                    primary_window: { used_percent: 15, reset_at: 1796390000, limit_window_seconds: 18000 },
                    secondary_window: { used_percent: 36, reset_at: 1796887658, limit_window_seconds: 604800 },
                  },
                }),
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ credits: [] }) }), {
            status: 200,
          });
        }
        if (url.endsWith("/api/v1/subscriptions/summary")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 1,
                  group_id: 2,
                  group_name: "claude-team",
                  status: "active",
                  daily_used_usd: 10,
                  daily_limit_usd: 50,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/v1/auth/me")) {
          return new Response(JSON.stringify({ data: { email: "dev@example.com", balance: 20 } }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    await service.upsertHub({
      name: "主号池 CPA",
      url: "http://127.0.0.1:8317",
      enabled: true,
      managementKey: "key-1",
    });
    await service.upsertSub2Api({
      name: "团队 Sub2API",
      url: "http://127.0.0.1:28080",
      email: "dev@example.com",
      enabled: true,
      token: "jwt-1",
    });

    // 1. Magpie 卡：Antigravity 与 Codex 同级出现在主窗口区、本机默认网关底部留空、单账号不重复写下次重置，且不被 CPA 同名账号吞掉
    const magpieAccounts = await service.discoverSourceUsageAccounts("magpie");
    assert.equal(magpieAccounts.length, 1);
    assert.equal(magpieAccounts[0].label, undefined);
    const magpieReport = await service.fetchSourceUsageReport("magpie", "magpie");
    assert.equal(magpieReport.status, "available");
    if (magpieReport.status === "available") {
      assert.equal(magpieReport.planLabel, "2 账号");
      assert.equal(magpieReport.windows.length, 2);
      assert.equal(magpieReport.windows[0].label, "Codex · 7 天");
      assert.equal(magpieReport.windows[0].shortLabel, "Codex 7d");
      assert.equal(magpieReport.windows[1].label, "Antigravity · 路由正常（额度查询受限）");
      assert.equal(magpieReport.windows[1].usedPct, null);
      assert.equal(magpieReport.windows[1].summary, false);
      assert.equal(Boolean(magpieReport.details?.some((d) => d.label === "数据来源")), false);
      assert.equal(Boolean(magpieReport.details?.some((d) => d.label === "下次额度恢复")), false);
      assert.equal(
        magpieReport.details?.find((d) => d.label === "可用重置券")?.value,
        "1 张",
      );
    }

    // 2. CLIProxyAPI 卡：按 Hub 独立成卡，包含同名 Codex 账号的两个窗口
    const cpaAccounts = await service.discoverSourceUsageAccounts("cliproxyapi");
    assert.equal(cpaAccounts.length, 1);
    assert.equal(cpaAccounts[0].label, "主号池 CPA");
    const cpaSourceId = (cpaAccounts[0].input as { sourceId: string }).sourceId;
    const cpaReport = await service.fetchSourceUsageReport("cliproxyapi", cpaSourceId);
    assert.equal(cpaReport.status, "available");
    if (cpaReport.status === "available") {
      assert.equal(cpaReport.windows.length, 2);
      assert.match(cpaReport.windows[0].label, /^Codex · /);
    }

    // 3. Sub2API 卡：分组前缀不重复写 "Sub2API · "
    const s2aAccounts = await service.discoverSourceUsageAccounts("sub2api");
    assert.equal(s2aAccounts.length, 1);
    assert.equal(s2aAccounts[0].label, "团队 Sub2API");
    const s2aSourceId = (s2aAccounts[0].input as { sourceId: string }).sourceId;
    const s2aReport = await service.fetchSourceUsageReport("sub2api", s2aSourceId);
    assert.equal(s2aReport.status, "available");
    if (s2aReport.status === "available") {
      assert.equal(s2aReport.windows[0].label, "claude-team · 每日限额");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("未接入的 CLIProxyAPI 与 Sub2API 各自展示独立「未接入」提示卡，接入后自动替换且多账号才展示下次额度恢复", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-unconfigured-cards-"));
  try {
    const store = new PoolConfigStore(dir);
    const future1 = new Date(Date.now() + 2 * 3600_000).toISOString();
    const future2 = new Date(Date.now() + 4 * 3600_000).toISOString();
    const service = new PoolUsageService(store, {
      magpieConfigDir: dir,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v1/magpie/quotas")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  provider: "codex",
                  user: "a1@example.com",
                  windows: [{ name: "5 hours", used: 40, remaining: 60, resetsAt: future1 }],
                },
                {
                  provider: "codex",
                  user: "a2@example.com",
                  windows: [{ name: "5 hours", used: 20, remaining: 80, resetsAt: future2 }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    // 1. CPA 与 Sub2API 未配置时，各自发现 1 张「未接入」卡片（status=available、windows=[]、无红字报错）
    const cpaCards = await service.discoverSourceUsageAccounts("cliproxyapi");
    assert.equal(cpaCards.length, 1);
    assert.equal(cpaCards[0].key, "cliproxyapi_unconfigured");
    const cpaReport = await service.fetchSourceUsageReport(
      "cliproxyapi",
      (cpaCards[0].input as { sourceId: string }).sourceId,
    );
    assert.equal(cpaReport.status, "available");
    if (cpaReport.status === "available") {
      assert.equal(cpaReport.planLabel, "未接入");
      assert.equal(cpaReport.windows.length, 0);
      assert.match(cpaReport.details?.[0]?.value ?? "", /添加 Hub/);
    }

    const s2aCards = await service.discoverSourceUsageAccounts("sub2api");
    assert.equal(s2aCards.length, 1);
    assert.equal(s2aCards[0].key, "sub2api_unconfigured");
    const s2aReport = await service.fetchSourceUsageReport(
      "sub2api",
      (s2aCards[0].input as { sourceId: string }).sourceId,
    );
    assert.equal(s2aReport.status, "available");
    if (s2aReport.status === "available") {
      assert.equal(s2aReport.planLabel, "未接入");
      assert.equal(s2aReport.windows.length, 0);
      assert.match(s2aReport.details?.[0]?.value ?? "", /添加站点/);
    }

    // 2. Magpie 卡片里不含「更多来源」，且多账号时展示「下次额度恢复」
    const magpieReport = await service.fetchSourceUsageReport("magpie", "magpie");
    assert.equal(magpieReport.status, "available");
    if (magpieReport.status === "available") {
      assert.equal(Boolean(magpieReport.details?.some((d) => d.label === "更多来源")), false);
      assert.match(
        magpieReport.details?.find((d) => d.label === "下次额度恢复")?.value ?? "",
        /Codex 5h.*总可用 \+20%/,
      );
    }

    // 3. 添加（即使停用）Sub2API 后，不再显示未接入提示卡
    await service.upsertSub2Api({
      name: "团队 Sub2API",
      url: "http://127.0.0.1:28080",
      email: "dev@example.com",
      enabled: false,
      token: "jwt-1",
    });
    assert.equal((await service.discoverSourceUsageAccounts("sub2api")).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Sub2API 适配器支持无硬上限订阅（屏蔽 10 位数虚拟无限余额并展示今日/累计与平台消耗）及 sk- API Key 走 /v1/usage", async () => {
  // 1. 团队无上限模式（虚拟余额 >= 1e8 + dashboard/stats）
  const teamRes = await readSub2ApiQuotas(
    {
      id: "s2a-team",
      name: "团队 Sub2API",
      url: "http://sub2api.example.com:28080",
      email: "member@example.com",
      enabled: true,
      token: "jwt-token",
      password: "",
    },
    {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/v1/subscriptions/summary")) {
          return new Response(
            JSON.stringify({
              data: {
                active_count: 1,
                subscriptions: [
                  {
                    id: 67,
                    group_id: 7,
                    group_name: "claude-max-20x",
                    status: "active",
                    expires_at: "2027-10-22T17:34:06+08:00",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/v1/auth/me")) {
          return new Response(
            JSON.stringify({ data: { email: "member@example.com", balance: 9999966763.51 } }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/v1/usage/dashboard/stats")) {
          return new Response(
            JSON.stringify({
              data: {
                today_requests: 1526,
                today_actual_cost: 60.99,
                total_requests: 158733,
                total_actual_cost: 22077.4,
                by_platform: [
                  { platform: "openai", today_requests: 1526, today_actual_cost: 60.99, total_actual_cost: 19043.18 },
                  { platform: "anthropic", today_requests: 0, today_actual_cost: 0, total_actual_cost: 3034.22 },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    },
  );
  assert.equal(teamRes.status.status, "ok");
  assert.equal(teamRes.accounts.length, 1);
  const acc = teamRes.accounts[0];
  assert.equal(acc.planLabel, "不限额");
  // 不应展示 10 位数虚拟无限余额
  assert.equal(acc.balances.some((b) => (b.remaining ?? 0) > 100_000_000), false);
  assert.equal(acc.balances.find((b) => b.id === "today_cost")?.used, 60.99);
  assert.equal(acc.balances.find((b) => b.id === "total_cost")?.used, 22077.4);
  assert.match(acc.notes?.find((n) => n.label === "OpenAI")?.value ?? "", /今日 \$60\.99/);
  assert.match(acc.notes?.find((n) => n.label === "订阅分组")?.value ?? "", /claude-max-20x/);

  // 2. sk-... API Key 模式直接请求 /v1/usage
  const keyRes = await readSub2ApiQuotas(
    {
      id: "s2a-key",
      name: "API Key 站点",
      url: "http://sub2api.example.com:28080",
      email: "",
      enabled: true,
      token: "sk-test-1234567890",
      password: "",
    },
    {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/usage")) {
          return new Response(
            JSON.stringify({
              isValid: true,
              planName: "claude-max-20x",
              mode: "unrestricted",
              remaining: -1,
              subscription: {
                daily_limit_usd: null,
                monthly_limit_usd: null,
                expires_at: "2027-10-22T17:34:06+08:00",
              },
              usage: {
                today: { actual_cost: 12.34, requests: 20 },
                total: { actual_cost: 616.58, requests: 688 },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    },
  );
  assert.equal(keyRes.status.status, "ok");
  assert.equal(keyRes.accounts.length, 1);
  assert.equal(keyRes.accounts[0].balances.find((b) => b.id === "today_cost")?.used, 12.34);
});

test("Sub2API 管理员角色自动读取 /api/v1/admin/accounts 缓存号池配额与重置券（跳过 window_minutes=0 与无配额 apikey 账号）", async () => {
  const res = await readSub2ApiQuotas(
    {
      id: "s2a-admin",
      name: "团队 Sub2API",
      url: "http://sub2api.example.com:28080",
      email: "admin@sub2api.local",
      enabled: true,
      token: "admin-jwt",
      password: "",
    },
    {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/v1/auth/me")) {
          return new Response(
            JSON.stringify({ data: { id: 1, email: "admin@sub2api.local", role: "admin" } }),
            { status: 200 },
          );
        }
        if (url.includes("/api/v1/admin/accounts")) {
          return new Response(
            JSON.stringify({
              data: {
                pages: 1,
                items: [
                  {
                    id: 5,
                    name: "账号甲",
                    platform: "openai",
                    type: "oauth",
                    status: "active",
                    schedulable: true,
                    extra: {
                      email: "user1@example.com",
                      codex_5h_window_minutes: 0,
                      codex_5h_used_percent: 0,
                      codex_7d_window_minutes: 10080,
                      codex_7d_used_percent: 40,
                      codex_7d_reset_at: "2026-12-12T17:05:58+08:00",
                      codex_reset_credit_snapshot: {
                        available_count: 2,
                        credits: [{ expires_at: "2026-12-26T06:12:49Z" }],
                      },
                    },
                  },
                  {
                    id: 51,
                    name: "账号乙",
                    platform: "openai",
                    type: "oauth",
                    status: "active",
                    schedulable: true,
                    extra: {
                      email: "user2@example.com",
                      codex_5h_window_minutes: 300,
                      codex_5h_used_percent: 15,
                      codex_5h_reset_at: "2026-12-07T22:00:00+08:00",
                      codex_7d_window_minutes: 10080,
                      codex_7d_used_percent: 60,
                      codex_7d_reset_at: "2026-12-10T15:38:37+08:00",
                      codex_reset_credit_snapshot: { available_count: 1 },
                    },
                  },
                  {
                    id: 10,
                    name: "super-relay-upstream",
                    platform: "anthropic",
                    type: "apikey",
                    status: "active",
                    schedulable: true,
                    extra: {},
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    },
  );

  assert.equal(res.status.status, "ok");
  assert.equal(res.accounts.length, 2);
  const acc1 = res.accounts.find((a) => a.displayName === "账号甲")!;
  assert.equal(acc1.windows.length, 1); // window_minutes=0 的假 5h 窗口被过滤
  assert.equal(acc1.windows[0].id, "weekly");
  assert.equal(acc1.windows[0].usedPct, 40);
  assert.equal(acc1.resetCredits?.availableCount, 2);

  const acc2 = res.accounts.find((a) => a.displayName === "账号乙")!;
  assert.equal(acc2.windows.length, 2);
  assert.equal(acc2.windows.find((w) => w.id === "five_hour")?.usedPct, 15);
  assert.equal(acc2.windows.find((w) => w.id === "weekly")?.usedPct, 60);
});
