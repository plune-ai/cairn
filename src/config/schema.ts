import { z } from "zod";
import type { DeciderConfig } from "../decider/types.js";

/** LLM provider (ADR-0002; Groq added in L1-02). */
export const ProviderSchema = z.enum(["anthropic", "openrouter", "groq"]);
export type Provider = z.infer<typeof ProviderSchema>;

/** Model settings for a single tier. */
export const ModelTierSchema = z.object({
  provider: ProviderSchema,
  model: z.string().min(1),
  supportsVision: z.boolean().default(false),
  temperature: z.number().optional(),
});
export type ModelTier = z.infer<typeof ModelTierSchema>;

/** Mapping tier → model (ADR-0002, see docs/architecture/data-contracts.md). */
export const ModelsConfigSchema = z.object({
  reasoning: ModelTierSchema, // designTestCases (+ identifyElements if vision)
  bulk: ModelTierSchema, // generateCode
  judge: ModelTierSchema, // LLM-as-judge (SDK-side)
  vision: ModelTierSchema.optional(), // if reasoning has no vision → aria-only fallback
});
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

/**
 * Named role over the tier map (L1-01). Only these two are routable; the cheap
 * LLM-as-judge scorer keeps the `judge` tier and is NOT a role (see ADR-0011).
 */
export const RoleSchema = z.enum(["worker", "reasoner"]);
export type Role = z.infer<typeof RoleSchema>;

/** A role override reuses the tier shape (provider + model + vision + temperature). */
export type RoleModel = ModelTier;

/** Optional per-role routing overrides, layered over `models` (the tier map). */
export type RolesConfig = Partial<Record<Role, RoleModel>>;

export const LlmProfileSchema = z.enum(["anthropic", "openrouter", "mixed"]);
export type LlmProfile = z.infer<typeof LlmProfileSchema>;

/** ADR-0022 decision layer: `off` or a provider. */
export const DeciderProviderSchema = z.enum(["off", "jev", "laya", "compat"]);

export const BrowserBackendSchema = z.enum(["lib", "cli"]);
export type BrowserBackend = z.infer<typeof BrowserBackendSchema>;

export interface LangfuseConfig {
  enabled: boolean;
  baseUrl?: string;
  publicKey?: string;
  secretKey?: string;
}

/** Full typed bot configuration. */
export interface AppConfig {
  llmProfile: LlmProfile;
  models: ModelsConfig;
  /** L1-01 per-role routing overrides (optional; layered over `models`). */
  roles?: RolesConfig;
  anthropicApiKey?: string;
  openrouterApiKey?: string;
  groqApiKey?: string;
  langfuse: LangfuseConfig;
  browser: { backend: BrowserBackend; channel?: string };
  maxRepair: number;
  /** K4 (ADR-0028): runs in a row a test is fixme'd with the same diagnosis before quarantine (env QUARANTINE_AFTER; default 3, 0 = never). */
  quarantineAfter?: number;
  /** Playwright worker count for running the generated tests (env PLAYWRIGHT_WORKERS; default 5). */
  playwrightWorkers: number;
  /** Language of generated test cases (env QA_TESTCASE_LANG; default "English"). */
  testCaseLanguage: string;
  /**
   * Per-step LLM timeout in ms (#110; env STEP_TIMEOUT_MS, default 240000). Bounds each structured
   * call so a pathologically slow provider (OpenRouter deepseek-r1/deepseek-chat) fails with an
   * actionable error instead of hanging — important for the MCP server. `0` disables the timeout.
   */
  stepTimeoutMs: number;
  /** ADR-0022: the opt-in decision layer — absent unless DECIDER / --decider names a provider. */
  decider?: DeciderConfig;
  /** ADR-0023 (#350): the mailbox/TOTP steps in explore and automate — absent unless MAILBOX / --mailbox turns them on. */
  mailbox?: "mailsac";
  /** ADR-0026 (#62): generated suites also get the UI checks (axe, layout defects, visual diff per breakpoint) — absent unless UI_CHECKS / --ui-checks turns them on. */
  uiChecks?: true;
}
