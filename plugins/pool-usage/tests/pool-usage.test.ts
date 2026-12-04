import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { aggregatePools, deduplicateAccounts, maskIdentity } from "../shared/aggregate";
import type { PoolAccountReading } from "../shared/contracts";
import {
  consumeCliproxyResetCredit,
  creditRedeemRequestId,
  readCliproxyHubQuotas,
} from "../server/adapters/cliproxyapi";
import { readMagpieQuotas } from "../server/adapters/magpie";
import { readSub2ApiQuotas } from "../server/adapters/sub2api";
import { PoolUsageService } from "../server/service";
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
      url: "http://127.0.0.1:8317",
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
