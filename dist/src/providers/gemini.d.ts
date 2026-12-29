import type { ModelCatalog, ModelInfo, Provider, InvokeOptions, ProviderResponse, ProviderError } from "./types.js";
export type GeminiCatalogParse = {
    ok: true;
    models: ModelInfo[];
} | {
    ok: false;
    reason: string;
};
/**
 * Parse `gemini models -o json` stdout into selectable models. Filters out
 * `"auto"` since planpong offers its own "CLI default" choice.
 */
export declare function parseGeminiCatalog(stdout: string): GeminiCatalogParse;
export interface GeminiHelpCapabilities {
    /**
     * `@google/gemini-cli` >= 0.72 supports UUID session resolution in
     * `--resume <uuid>` alongside the `--session-id` flag. Older versions
     * (such as 0.32) accepted only 1-based indices and `"latest"`.
     */
    supportsUuidResume: boolean;
}
/** Pure parse of `gemini --help` output. */
export declare function parseGeminiHelp(helpText: string): GeminiHelpCapabilities;
/**
 * Build argv for `gemini -p`. Pure function, no I/O.
 *
 * The `gemini` CLI's `-p/--prompt` flag requires a string value (the help text
 * is misleading on this point). Per the CLI source, stdin content is appended
 * to the `-p` argument, so passing `-p ""` plus a stdin pipe works the same as
 * codex's `exec -` pattern: the model sees only the stdin content.
 *
 * `--skip-trust` bypasses the "trusted folder" gate added in gemini CLI 0.32.
 * Without it, gemini exits 55 in any directory the user has not interactively
 * acknowledged as trusted, which would block planpong runs in fresh repos,
 * temp directories, and CI shells.
 *
 * Session resumption: `gemini` generates its own `session_id` UUID on round 1
 * (returned in `--output-format json`). When `resumeSessionId` is provided on
 * subsequent rounds, `--resume <id>` resumes that session by UUID (supported
 * in `@google/gemini-cli` 0.72+; guarded by `probeHelp()` during invoke so
 * older CLIs never receive an unsupported UUID resume).
 */
export declare function buildArgs(options: InvokeOptions): string[];
export type ExtractResult = {
    ok: true;
    text: string;
    sessionId?: string;
} | {
    ok: false;
    message: string;
    code?: number;
};
/**
 * Parse gemini's `--output-format json` envelope. Pure function.
 *
 * Envelope shape (verified against @google/gemini-cli 0.32 and 0.72):
 *   success: { session_id, response, stats }
 *   error:   { session_id, error: { type, message, code } }
 */
export declare function extractResponse(stdout: string): ExtractResult;
/**
 * Classify a gemini invocation failure. Always returns `fatal`: gemini CLI
 * does not accept a structured-output schema flag, so there is no capability
 * axis to downgrade along.
 */
export declare function classifyError(evidence: string, exitCode: number, overrides?: {
    message?: string;
    stderr?: string;
}): ProviderError;
/**
 * Known gemini failures that deserve a specific message. States only what
 * the CLI reported: we have seen one account rejected, not a documented
 * policy, so no claims about which account tiers work.
 */
export declare function describeKnownGeminiError(evidence: string): string | null;
export type GeminiResult = {
    ok: true;
    output: string;
    sessionId?: string;
} | {
    ok: false;
    error: ProviderError;
};
/**
 * Pure interpretation of one `gemini -p` run. Gemini can print unrelated
 * notices on stdout (e.g. "MCP issues detected") while the real failure is
 * on stderr, so evidence always combines both streams.
 */
export declare function interpretGeminiResult(run: {
    stdout: string | undefined;
    stderr: string | undefined;
    exitCode: number;
}): GeminiResult;
export declare class GeminiProvider implements Provider {
    name: string;
    private helpCache;
    private catalogCache;
    private probeHelp;
    invoke(prompt: string, options: InvokeOptions): Promise<ProviderResponse>;
    isAvailable(): Promise<boolean>;
    /**
     * Always returns false: `@google/gemini-cli` (through 0.72) does not expose
     * a `--json-schema` or `--output-schema` flag.
     */
    checkStructuredOutputSupport(): Promise<boolean>;
    markNonCapable(): void;
    getModels(): string[];
    getEffortLevels(): string[];
    getModelCatalog(): Promise<ModelCatalog>;
}
