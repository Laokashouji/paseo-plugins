import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  preferencesSchema,
  type SourcesPublicConfig,
} from "../shared/contracts";

const magpieStoredSchema = z.object({
  enabled: z.boolean().default(true),
  url: z.string().default(""),
  allowOfflineCache: z.boolean().default(true),
  apiKey: z.string().default(""),
});

const hubStoredSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  enabled: z.boolean().default(true),
  managementKey: z.string().default(""),
});

const sub2ApiStoredSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  email: z.string().default(""),
  enabled: z.boolean().default(true),
  token: z.string().default(""),
  password: z.string().default(""),
});

const storedConfigSchema = z.object({
  version: z.literal(1).default(1),
  magpie: magpieStoredSchema.default({
    enabled: true,
    url: "",
    allowOfflineCache: true,
    apiKey: "",
  }),
  hubs: z.array(hubStoredSchema).default([]),
  sub2apis: z.array(sub2ApiStoredSchema).default([]),
  preferences: preferencesSchema.default({
    exposePoolSummaryInUsage: true,
    exposeIndividualAccountsInUsage: false,
    showSidebarEntry: false,
    refreshMode: "on_open",
    refreshIntervalSeconds: 300,
  }),
});

export type StoredConfig = z.infer<typeof storedConfigSchema>;
export type StoredHub = z.infer<typeof hubStoredSchema>;
export type StoredSub2Api = z.infer<typeof sub2ApiStoredSchema>;
export type StoredMagpie = z.infer<typeof magpieStoredSchema>;

export function defaultDataDir(): string {
  return path.join(
    process.env.PASEO_HOME || path.join(homedir(), ".paseo"),
    "plugin-data",
    "pool-usage",
  );
}

function secretHint(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 4) return "****";
  return `****${trimmed.slice(-4)}`;
}

export function toPublicConfig(config: StoredConfig): SourcesPublicConfig {
  return {
    magpie: {
      enabled: config.magpie.enabled,
      url: config.magpie.url,
      allowOfflineCache: config.magpie.allowOfflineCache,
      hasApiKey: config.magpie.apiKey.trim().length > 0,
      apiKeyHint: secretHint(config.magpie.apiKey),
    },
    hubs: config.hubs.map((hub) => ({
      id: hub.id,
      name: hub.name,
      url: hub.url,
      enabled: hub.enabled,
      hasManagementKey: hub.managementKey.trim().length > 0,
      keyHint: secretHint(hub.managementKey),
    })),
    sub2apis: config.sub2apis.map((site) => ({
      id: site.id,
      name: site.name,
      url: site.url,
      email: site.email,
      enabled: site.enabled,
      hasToken: site.token.trim().length > 0,
      tokenHint: secretHint(site.token),
      hasPassword: site.password.trim().length > 0,
    })),
    preferences: config.preferences,
  };
}

export class PoolConfigStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly dir = defaultDataDir()) {}

  private filePath(): string {
    return path.join(this.dir, "config.json");
  }

  async read(): Promise<StoredConfig> {
    try {
      const raw = JSON.parse(await readFile(this.filePath(), "utf8"));
      return storedConfigSchema.parse(raw);
    } catch {
      return storedConfigSchema.parse({});
    }
  }

  update(change: (current: StoredConfig) => StoredConfig): Promise<StoredConfig> {
    const task = this.queue.then(async () => {
      const next = storedConfigSchema.parse(change(await this.read()));
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const target = this.filePath();
      const tmp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
        await rename(tmp, target);
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
      return next;
    });
    this.queue = task.catch(() => undefined);
    return task;
  }
}
