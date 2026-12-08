import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  consumeResetCredit,
  readSnapshot,
  readSources,
  removeHub,
  removeSub2Api,
  saveMagpieConfig,
  savePreferences,
  testHub,
  testSub2Api,
  upsertHub,
  upsertSub2Api,
} from "./shared/contracts";
import { PoolUsageService } from "./server/service";

const sourceInputSchema = z.object({ sourceId: z.string().min(1) });
const accountInputSchema = z.object({ accountKey: z.string().min(1) });

export default function contribute(server: PluginServerContext) {
  const service = new PoolUsageService();

  // 1. 按来源分别接入 Paseo 原生配额面板（卡片标题直接显示来源名称，卡片内分列各模型/供应商）
  const sources = [
    { id: "pool-magpie", label: "Magpie", kind: "magpie" },
    { id: "pool-cliproxyapi", label: "CLIProxyAPI", kind: "cliproxyapi" },
    { id: "pool-sub2api", label: "Sub2API", kind: "sub2api" },
  ] as const;

  for (const src of sources) {
    server.registerUsageSource({
      id: src.id,
      label: src.label,
      input: sourceInputSchema,
      async discover(scope) {
        if (scope.kind !== "global") return [];
        return service.discoverSourceUsageAccounts(src.kind);
      },
      async fetch(rawInput) {
        const { sourceId } = sourceInputSchema.parse(rawInput);
        return service.fetchSourceUsageReport(src.kind, sourceId);
      },
    });
  }

  // 2. 可选在 Paseo 原生配额面板展开单账号明细卡
  server.registerUsageSource({
    id: "pool-accounts",
    label: "号池单账号",
    input: accountInputSchema,
    async discover(scope) {
      if (scope.kind !== "global") return [];
      return service.discoverIndividualUsageAccounts();
    },
    async fetch(rawInput) {
      const { accountKey } = accountInputSchema.parse(rawInput);
      return service.fetchIndividualUsageReport(accountKey);
    },
  });

  // 3. 看板与配置 RPC
  server.handle(readSnapshot, ({ force, cachedOnly }) =>
    service.snapshot({ force: Boolean(force), cachedOnly: Boolean(cachedOnly) }),
  );
  server.handle(readSources, () => service.readPublicConfig());
  server.handle(saveMagpieConfig, (input) => service.saveMagpie(input));
  server.handle(savePreferences, (input) => service.savePreferences(input));
  server.handle(upsertHub, (input) => service.upsertHub(input));
  server.handle(removeHub, ({ id }) => service.removeHub(id));
  server.handle(testHub, (input) => service.testHub(input));
  server.handle(upsertSub2Api, (input) => service.upsertSub2Api(input));
  server.handle(removeSub2Api, ({ id }) => service.removeSub2Api(id));
  server.handle(testSub2Api, (input) => service.testSub2Api(input));
  server.handle(consumeResetCredit, (input) => service.consumeResetCredit(input));

  return () => {
    service.invalidate();
  };
}
