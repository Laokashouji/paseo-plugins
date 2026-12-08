import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const poolToneSchema = z.enum(["default", "ok", "warning", "danger"]);
export type PoolTone = z.infer<typeof poolToneSchema>;

export const poolSourceKindSchema = z.enum(["magpie", "cliproxyapi", "sub2api"]);
export type PoolSourceKind = z.infer<typeof poolSourceKindSchema>;

export const poolWindowReadingSchema = z.object({
  /** Canonical slot id used to align segments across accounts, e.g. "five_hour", "weekly", "gemini:five_hour". */
  id: z.string(),
  label: z.string(),
  shortLabel: z.string(),
  /** Logical sub-pool name if a provider separates model families, e.g. "Gemini" or "Claude & GPT". */
  poolGroup: z.string().nullable().default(null),
  /** Duration tier used for weekly-exhaustion clamping. */
  tier: z.enum(["session", "weekly", "daily", "monthly", "other"]).default("other"),
  usedPct: z.number().min(0).max(100),
  remainingPct: z.number().min(0).max(100),
  resetsAt: z.string().nullable().default(null),
});
export type PoolWindowReading = z.infer<typeof poolWindowReadingSchema>;

export const poolBalanceReadingSchema = z.object({
  id: z.string(),
  label: z.string(),
  used: z.number().nullable().default(null),
  remaining: z.number().nullable().default(null),
  limit: z.number().nullable().default(null),
  unit: z.enum(["usd", "credits", "requests", "tokens"]),
  resetsAt: z.string().nullable().default(null),
});
export type PoolBalanceReading = z.infer<typeof poolBalanceReadingSchema>;

export const resetCreditSchema = z.object({
  availableCount: z.number().int().nonnegative(),
  nextCreditId: z.string().nullable().default(null),
  nextExpiresAt: z.string().nullable().default(null),
});
export type ResetCreditInfo = z.infer<typeof resetCreditSchema>;

export const poolNoteSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
  tone: poolToneSchema.default("default"),
});
export type PoolNote = z.infer<typeof poolNoteSchema>;

export const poolAccountReadingSchema = z.object({
  /** Stable opaque key safe for Paseo UsageAccount.key ([A-Za-z0-9._-]{1,128}). */
  key: z.string(),
  /** Deduplication fingerprint (SHA-256 hash of canonical identity), never raw email/token. */
  fingerprint: z.string().nullable().default(null),
  sourceKind: poolSourceKindSchema,
  sourceId: z.string(),
  sourceName: z.string(),
  /** Original account id inside the source (needed e.g. for CPA reset-credit redemption). */
  sourceAccountId: z.string(),
  providerId: z.string(),
  providerLabel: z.string(),
  /** Masked account display name, e.g. "la***@gmail.com" or alias. */
  displayName: z.string(),
  planLabel: z.string().nullable().default(null),
  checkedAt: z.string(),
  lastServedAt: z.string().nullable().default(null),
  stale: z.boolean().default(false),
  error: z.string().nullable().default(null),
  windows: z.array(poolWindowReadingSchema),
  balances: z.array(poolBalanceReadingSchema).default([]),
  notes: z.array(poolNoteSchema).optional(),
  resetCredits: resetCreditSchema.nullable().default(null),
  canRedeemResetCredit: z.boolean().default(false),
});
export type PoolAccountReading = z.infer<typeof poolAccountReadingSchema>;

export const windowSegmentSchema = z.object({
  accountKey: z.string(),
  displayName: z.string(),
  sourceName: z.string(),
  sourceKind: poolSourceKindSchema,
  sourceId: z.string(),
  sourceAccountId: z.string(),
  planLabel: z.string().nullable(),
  remainingPct: z.number(),
  effectiveRemainingPct: z.number(),
  usedPct: z.number(),
  resetsAt: z.string().nullable(),
  effectiveRefillAt: z.string().nullable(),
  blockedByWeekly: z.boolean(),
  tone: poolToneSchema,
  resetCreditCount: z.number().int().nonnegative(),
  nextCreditId: z.string().nullable(),
  canRedeemResetCredit: z.boolean(),
  lastServedAt: z.string().nullable(),
});
export type WindowSegment = z.infer<typeof windowSegmentSchema>;

export const aggregatedWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  shortLabel: z.string(),
  poolGroup: z.string().nullable(),
  tier: z.enum(["session", "weekly", "daily", "monthly", "other"]),
  pooledRemainingPct: z.number(),
  pooledUsedPct: z.number(),
  tone: poolToneSchema,
  activeAccounts: z.number().int().nonnegative(),
  totalAccounts: z.number().int().nonnegative(),
  nextResetAt: z.string().nullable(),
  nextResetGainPct: z.number().nullable(),
  segments: z.array(windowSegmentSchema),
});
export type AggregatedWindow = z.infer<typeof aggregatedWindowSchema>;

export const providerPoolSummarySchema = z.object({
  providerId: z.string(),
  providerLabel: z.string(),
  accountCount: z.number().int().nonnegative(),
  healthyCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  totalResetCredits: z.number().int().nonnegative(),
  sources: z.array(z.string()),
  windows: z.array(aggregatedWindowSchema),
  balances: z.array(poolBalanceReadingSchema),
  accounts: z.array(poolAccountReadingSchema),
});
export type ProviderPoolSummary = z.infer<typeof providerPoolSummarySchema>;

export const sourceStatusSchema = z.object({
  id: z.string(),
  kind: poolSourceKindSchema,
  name: z.string(),
  enabled: z.boolean(),
  status: z.enum(["ok", "cached", "error", "disabled"]),
  accountCount: z.number().int().nonnegative(),
  message: z.string().nullable(),
  checkedAt: z.string(),
});
export type SourceStatus = z.infer<typeof sourceStatusSchema>;

export const poolSnapshotSchema = z.object({
  checkedAt: z.string(),
  pools: z.array(providerPoolSummarySchema),
  sources: z.array(sourceStatusSchema),
  totalAccounts: z.number().int().nonnegative(),
  fetched: z.boolean().default(true),
});
export type PoolSnapshot = z.infer<typeof poolSnapshotSchema>;

// --- Configuration schemas (public view never leaks plaintext secrets) ---

export const magpiePublicConfigSchema = z.object({
  enabled: z.boolean(),
  url: z.string(),
  allowOfflineCache: z.boolean(),
  hasApiKey: z.boolean(),
  apiKeyHint: z.string(),
});
export type MagpiePublicConfig = z.infer<typeof magpiePublicConfigSchema>;

export const hubPublicConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  enabled: z.boolean(),
  hasManagementKey: z.boolean(),
  keyHint: z.string(),
});
export type HubPublicConfig = z.infer<typeof hubPublicConfigSchema>;

export const sub2ApiPublicConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  email: z.string(),
  enabled: z.boolean(),
  hasToken: z.boolean(),
  tokenHint: z.string(),
  hasPassword: z.boolean(),
});
export type Sub2ApiPublicConfig = z.infer<typeof sub2ApiPublicConfigSchema>;

export const refreshModeSchema = z.enum(["manual", "on_open", "interval"]);
export type RefreshMode = z.infer<typeof refreshModeSchema>;

export const preferencesSchema = z.object({
  exposePoolSummaryInUsage: z.boolean().default(true),
  exposeIndividualAccountsInUsage: z.boolean().default(false),
  showSidebarEntry: z.boolean().default(false),
  refreshMode: refreshModeSchema.default("on_open"),
  refreshIntervalSeconds: z.number().int().min(30).max(86_400).default(300),
});
export type PoolPreferences = z.infer<typeof preferencesSchema>;

export const sourcesPublicConfigSchema = z.object({
  magpie: magpiePublicConfigSchema,
  hubs: z.array(hubPublicConfigSchema),
  sub2apis: z.array(sub2ApiPublicConfigSchema),
  preferences: preferencesSchema,
});
export type SourcesPublicConfig = z.infer<typeof sourcesPublicConfigSchema>;

// --- RPC contracts ---

export const readSnapshot = defineRpc({
  name: "pool.snapshot",
  input: z.object({
    force: z.boolean().optional(),
    cachedOnly: z.boolean().optional(),
  }),
  output: poolSnapshotSchema,
});

export const readSources = defineRpc({
  name: "pool.sources.read",
  input: z.object({}),
  output: sourcesPublicConfigSchema,
});

export const saveMagpieConfig = defineRpc({
  name: "pool.magpie.save",
  input: z.object({
    enabled: z.boolean(),
    url: z.string().max(512).default(""),
    allowOfflineCache: z.boolean().default(true),
    /** Omit or pass undefined to keep existing key; pass "" to clear. */
    apiKey: z.string().max(512).optional(),
  }),
  output: sourcesPublicConfigSchema,
});

export const savePreferences = defineRpc({
  name: "pool.prefs.save",
  input: preferencesSchema,
  output: sourcesPublicConfigSchema,
});

export const upsertHub = defineRpc({
  name: "pool.hub.upsert",
  input: z.object({
    id: z.string().max(64).optional(),
    name: z.string().trim().min(1).max(80),
    url: z.string().trim().min(1).max(512),
    enabled: z.boolean().default(true),
    /** Omit when editing to keep existing key. */
    managementKey: z.string().max(512).optional(),
  }),
  output: sourcesPublicConfigSchema,
});

export const removeHub = defineRpc({
  name: "pool.hub.remove",
  input: z.object({ id: z.string().min(1).max(64) }),
  output: sourcesPublicConfigSchema,
});

export const testHub = defineRpc({
  name: "pool.hub.test",
  input: z.object({
    id: z.string().max(64).optional(),
    url: z.string().trim().min(1).max(512),
    managementKey: z.string().max(512).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    accountCount: z.number().int().nonnegative(),
    message: z.string(),
  }),
});

export const upsertSub2Api = defineRpc({
  name: "pool.sub2api.upsert",
  input: z.object({
    id: z.string().max(64).optional(),
    name: z.string().trim().min(1).max(80),
    url: z.string().trim().min(1).max(512),
    email: z.string().max(200).default(""),
    enabled: z.boolean().default(true),
    token: z.string().max(2048).optional(),
    password: z.string().max(256).optional(),
  }),
  output: sourcesPublicConfigSchema,
});

export const removeSub2Api = defineRpc({
  name: "pool.sub2api.remove",
  input: z.object({ id: z.string().min(1).max(64) }),
  output: sourcesPublicConfigSchema,
});

export const testSub2Api = defineRpc({
  name: "pool.sub2api.test",
  input: z.object({
    id: z.string().max(64).optional(),
    url: z.string().trim().min(1).max(512),
    email: z.string().max(200).optional(),
    token: z.string().max(2048).optional(),
    password: z.string().max(256).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    accountCount: z.number().int().nonnegative(),
    message: z.string(),
  }),
});

export const consumeResetCredit = defineRpc({
  name: "pool.credit.consume",
  input: z.object({
    hubId: z.string().min(1).max(64),
    accountId: z.string().min(1).max(200),
    creditId: z.string().min(1).max(200),
  }),
  output: z.object({
    outcome: z.enum(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]),
    warning: z.string().nullable().default(null),
  }),
});
