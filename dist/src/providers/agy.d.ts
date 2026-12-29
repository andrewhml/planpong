import type { InvokeOptions, ModelCatalog, ModelInfo, Provider, ProviderError, ProviderResponse } from "./types.js";
export interface AgyHelpCapabilities {
    supportsJsonSchema: boolean;
    supportsDisableSlashCommands: boolean;
    supportsEffort: boolean;
    advertisedEfforts: string[] | null;
}
/** Pure parse of `agy --help` output. */
export declare function parseAgyHelp(helpText: string): AgyHelpCapabilities;
/**
 * Decide whether to pass `--effort`. Drops unknown or unsupported values with
 * a warning rather than sending them to agy, matching claude.ts.
 */
export declare function resolveEffortArgs(effort: string | undefined, help: AgyHelpCapabilities): {
    args: string[];
    warning?: string;
};
export type AgyCatalogParse = {
    ok: true;
    models: ModelInfo[];
} | {
    ok: false;
    reason: string;
};
/**
 * Parse `agy models` stdout into grouped base models with effort levels.
 *
 * When piped, `agy models` emits tab-separated lines `<slug>\t<Display Name>`
 * (and space-padded columns on a TTY). Effort variants such as
 * `gemini-4-neon-xhigh\tGemini Neon (XHigh)` are grouped into base model
 * `gemini-4-neon` with `efforts: ["low", "medium", "high", "xhigh"]`, which
 * `agy --model gemini-4-neon --effort xhigh` accepts natively.
 */
export declare function parseAgyCatalog(stdout: string): AgyCatalogParse;
/**
 * Build argv for `agy` headless mode. Pure function, no I/O.
 *
 * When stdin is piped and `-p`/`--print` is omitted, `agy` automatically runs
 * in print mode reading the prompt from stdin (avoiding shell ARG_MAX limits).
 * `newSessionId` is ignored because `agy` generates its own `conversation_id`
 * returned in the JSON envelope; subsequent rounds pass `--resume <id>`.
 */
export declare function buildArgs(options: InvokeOptions, extras?: {
    schemaFile?: string | null;
    effortArgs?: string[];
    disableSlashCommands?: boolean;
}): string[];
export declare function extractAgyEnvelopeError(stdout: string): string | null;
export declare function classifyError(evidence: string, exitCode: number, overrides?: {
    message?: string;
    stderr?: string;
    structuredMode?: boolean;
}): ProviderError;
export type AgyResult = {
    ok: true;
    output: string;
    sessionId?: string;
} | {
    ok: false;
    error: ProviderError;
};
/**
 * Pure interpretation of one `agy --output-format json` run.
 *
 * Envelope shape (verified against agy 1.6.4):
 *   success: { conversation_id, status: "SUCCESS", response, structured_output?, usage }
 *   error:   { conversation_id, status: "ERROR", response: "", error: string, finished_reason: "error" }
 */
export declare function interpretAgyResult(run: {
    stdout: string | undefined;
    stderr: string | undefined;
    exitCode: number;
}, structuredMode: boolean): AgyResult;
export declare class AgyProvider implements Provider {
    name: string;
    private capabilityCache;
    private helpCache;
    private catalogCache;
    private probeHelp;
    invoke(prompt: string, options: InvokeOptions): Promise<ProviderResponse>;
    isAvailable(): Promise<boolean>;
    checkStructuredOutputSupport(): Promise<boolean>;
    markNonCapable(): void;
    getModels(): string[];
    getEffortLevels(): string[];
    getModelCatalog(): Promise<ModelCatalog>;
}
