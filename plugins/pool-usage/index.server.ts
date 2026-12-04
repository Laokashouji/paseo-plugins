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

const summaryInputSchema = z.object({ providerId: z.string().min(1) });
const accountInputSchema = z.object({ accountKey: z.string().min(1) });

export default function contribute(server: PluginServerContext) {
  const service = new PoolUsageService();

  // 1. 接入 Paseo 原生配额面板（聚合号池汇总卡）
  server.registerUsageSource({
    id: "pool-summary",
    label: "号池聚合",
    input: summaryInputSchema,
    async discover(scope) {
      if (scope.kind !== "global") return [];
      return service.discoverSummaryUsageAccounts();
    },
    async fetch(rawInput) {
      const { providerId } = summaryInputSchema.parse(rawInput);
      return service.fetchSummaryUsageReport(providerId);
    },
  });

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
  server.handle(readSnapshot, ({ force }) => service.snapshot(Boolean(force)));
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
