import { execa } from "execa";
import { z } from "zod";
import {
  assertMutuallyExclusiveSessions,
  buildCatalog,
  logClassificationFailure,
  summarizeStderr,
} from "./shared.js";
import type {
  ModelCatalog,
  ModelInfo,
  Provider,
  InvokeOptions,
  ProviderResponse,
  ProviderError,
} from "./types.js";

// Built-in fallback, snapshot of `gemini models -o json` taken 2026-12-29
// with @google/gemini-cli 0.72.0. Used when live discovery fails.
const MODELS = ["gemini-2.5-pro", "gemini-3.5-flash", "gemini-3.1-flash-lite"];

const GeminiModelEntrySchema = z.object({
  modelId: z.string().optional(),
  id: z.string().optional(),
});

const GeminiCatalogSchema = z.array(GeminiModelEntrySchema);

export type GeminiCatalogParse =
  | { ok: true; models: ModelInfo[] }
  | { ok: false; reason: string };

/**
 * Parse `gemini models -o json` stdout into selectable models. Filters out
 * `"auto"` since planpong offers its own "CLI default" choice.
 */
export function parseGeminiCatalog(stdout: string): GeminiCatalogParse {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "output was not JSON" };
  }
  const parsed = GeminiCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "unrecognized catalog shape" };
  }
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const entry of parsed.data) {
    const id = (entry.modelId ?? entry.id ?? "").trim();
    if (!id || id === "auto" || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, efforts: [] });
  }
  if (models.length === 0) {
    return { ok: false, reason: "catalog listed no models" };
  }
  return { ok: true, models };
}

export interface GeminiHelpCapabilities {
  /**
   * `@google/gemini-cli` >= 0.72 supports UUID session resolution in
   * `--resume <uuid>` alongside the `--session-id` flag. Older versions
   * (such as 0.32) accepted only 1-based indices and `"latest"`.
   */
  supportsUuidResume: boolean;
}

/** Pure parse of `gemini --help` output. */
export function parseGeminiHelp(helpText: string): GeminiHelpCapabilities {
  return {
    supportsUuidResume: /--session-id\b/.test(helpText),
  };
}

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
export function buildArgs(options: InvokeOptions): string[] {
  const args = ["-p", "", "--skip-trust", "--output-format", "json"];
  if (options.model) {
    args.push("-m", options.model);
  }
  if (options.resumeSessionId) {
    args.push("--resume", options.resumeSessionId);
  }
  return args;
}

export type ExtractResult =
  | { ok: true; text: string; sessionId?: string }
  | { ok: false; message: string; code?: number };

/**
 * Parse gemini's `--output-format json` envelope. Pure function.
 *
 * Envelope shape (verified against @google/gemini-cli 0.32 and 0.72):
 *   success: { session_id, response, stats }
 *   error:   { session_id, error: { type, message, code } }
 */
export function extractResponse(stdout: string): ExtractResult {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return {
      ok: false,
      message: "could not parse gemini JSON envelope",
      code: undefined,
    };
  }
  if (envelope === null || typeof envelope !== "object") {
    return {
      ok: false,
      message: "could not parse gemini JSON envelope",
      code: undefined,
    };
  }
  const obj = envelope as Record<string, unknown>;
  if (
    obj.error &&
    typeof obj.error === "object" &&
    obj.error !== null
  ) {
    const err = obj.error as Record<string, unknown>;
    const message =
      typeof err.message === "string" ? err.message : "gemini reported error";
    const code = typeof err.code === "number" ? err.code : undefined;
    return { ok: false, message, code };
  }
  if (typeof obj.response === "string") {
    const sessionId =
      typeof obj.session_id === "string" && obj.session_id.length > 0
        ? obj.session_id
        : undefined;
    return {
      ok: true,
      text: obj.response,
      ...(sessionId ? { sessionId } : {}),
    };
  }
  return {
    ok: false,
    message: "gemini envelope missing response and error fields",
    code: undefined,
  };
}

/**
 * Classify a gemini invocation failure. Always returns `fatal`: gemini CLI
 * does not accept a structured-output schema flag, so there is no capability
 * axis to downgrade along.
 */
export function classifyError(
  evidence: string,
  exitCode: number,
  overrides: { message?: string; stderr?: string } = {},
): ProviderError {
  return {
    kind: "fatal",
    message:
      overrides.message ||
      summarizeStderr(evidence) ||
      `gemini exited with code ${exitCode}`,
    exitCode,
    stderr: overrides.stderr ?? evidence,
  };
}

/**
 * Known gemini failures that deserve a specific message. States only what
 * the CLI reported: we have seen one account rejected, not a documented
 * policy, so no claims about which account tiers work.
 */
export function describeKnownGeminiError(evidence: string): string | null {
  if (!/IneligibleTierError|UNSUPPORTED_CLIENT/.test(evidence)) return null;
  const reason =
    evidence.match(/reasonMessage:\s*'([^']+)'/)?.[1] ??
    evidence.match(/IneligibleTierError:\s*(.+)/)?.[1]?.trim();
  const code = evidence.match(/reasonCode:\s*'([^']+)'/)?.[1] ?? "UNSUPPORTED_CLIENT";
  return (
    `gemini CLI rejected this account (IneligibleTierError: ${code}).` +
    (reason ? ` Provider reason: ${reason}` : "") +
    ` To keep reviewing now, set reviewer.provider to agy, claude, or codex.`
  );
}

export type GeminiResult =
  | { ok: true; output: string; sessionId?: string }
  | { ok: false; error: ProviderError };

/**
 * Pure interpretation of one `gemini -p` run. Gemini can print unrelated
 * notices on stdout (e.g. "MCP issues detected") while the real failure is
 * on stderr, so evidence always combines both streams.
 */
export function interpretGeminiResult(run: {
  stdout: string | undefined;
  stderr: string | undefined;
  exitCode: number;
}): GeminiResult {
  const stdout = run.stdout ?? "";
  const stderr = run.stderr ?? "";
  let stdoutEvidence = "";
  let exitCode = run.exitCode;
  if (stdout.trim().length > 0) {
    const parsed = extractResponse(stdout);
    if (parsed.ok) {
      return {
        ok: true,
        output: parsed.text,
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
      };
    }
    exitCode = parsed.code ?? run.exitCode;
    // A real envelope error carries its own message; otherwise stdout was
    // not an envelope and its raw text is the evidence.
    stdoutEvidence =
      parsed.message === "could not parse gemini JSON envelope"
        ? stdout
        : parsed.message;
  }
  const evidence = [stdoutEvidence, stderr].filter(Boolean).join("\n");
  const known = describeKnownGeminiError(evidence);
  const message =
    known ??
    ([summarizeStderr(stderr), stdoutEvidence && summarizeStderr(stdoutEvidence)]
      .filter(Boolean)
      .join("\n") ||
      undefined);
  return { ok: false, error: classifyError(evidence, exitCode, { message, stderr }) };
}

export class GeminiProvider implements Provider {
  name = "gemini";
  private helpCache: Promise<GeminiHelpCapabilities> | null = null;
  private catalogCache: ModelCatalog | null = null;

  private probeHelp(): Promise<GeminiHelpCapabilities> {
    if (!this.helpCache) {
      this.helpCache = execa("gemini", ["--help"], {
        preferLocal: true,
        timeout: 15_000,
        reject: false,
      })
        .then((r) => parseGeminiHelp(`${r.stdout ?? ""}\n${r.stderr ?? ""}`))
        .catch(() => parseGeminiHelp(""));
    }
    return this.helpCache;
  }

  async invoke(
    prompt: string,
    options: InvokeOptions,
  ): Promise<ProviderResponse> {
    assertMutuallyExclusiveSessions(this.name, options);

    const args = buildArgs(options);
    const start = Date.now();
    try {
      const result = await execa("gemini", args, {
        cwd: options.cwd,
        preferLocal: true,
        timeout: options.timeout ?? 600_000,
        reject: false,
        input: prompt,
      });
      const duration = Date.now() - start;
      const interpreted = interpretGeminiResult({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode ?? 1,
      });
      if (interpreted.ok) {
        // Only advertise sessionId to the state machine when this gemini CLI
        // version supports UUID resumption (verified via --session-id in help).
        const canResume =
          interpreted.sessionId !== undefined &&
          (await this.probeHelp()).supportsUuidResume;
        return {
          ok: true,
          output: interpreted.output,
          duration,
          ...(canResume ? { sessionId: interpreted.sessionId } : {}),
        };
      }
      logClassificationFailure(
        this.name,
        interpreted.error.exitCode,
        interpreted.error.message,
      );
      return { ok: false, error: interpreted.error, duration };
    } catch (error) {
      const duration = Date.now() - start;
      const message =
        error instanceof Error ? error.message : "Unknown error invoking gemini";
      return {
        ok: false,
        error: { kind: "fatal", message, exitCode: 1 },
        duration,
      };
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      const result = await execa("gemini", ["--version"], {
        preferLocal: true,
        timeout: 15_000,
        reject: false,
      });
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Always returns false: `@google/gemini-cli` (through 0.72) does not expose
   * a `--json-schema` or `--output-schema` flag.
   */
  async checkStructuredOutputSupport(): Promise<boolean> {
    return false;
  }

  markNonCapable(): void {
    // No-op for symmetry with the other providers.
  }

  getModels(): string[] {
    return MODELS;
  }

  getEffortLevels(): string[] {
    return ["default"];
  }

  async getModelCatalog(): Promise<ModelCatalog> {
    if (this.catalogCache) return this.catalogCache;

    let reason: string;
    try {
      const result = await execa("gemini", ["models", "-o", "json"], {
        preferLocal: true,
        timeout: 15_000,
        reject: false,
      });
      if (result.exitCode === 0) {
        const parsed = parseGeminiCatalog(result.stdout ?? "");
        if (parsed.ok) {
          this.catalogCache = buildCatalog("live", parsed.models);
          return this.catalogCache;
        }
        reason = parsed.reason;
      } else {
        reason = result.timedOut
          ? "timed out"
          : result.exitCode === undefined
            ? `could not run gemini${result.code ? ` (${result.code})` : ""}`
            : `exit ${result.exitCode}`;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : "could not run gemini";
    }

    this.catalogCache = buildCatalog(
      "static",
      MODELS.map((id) => ({ id, efforts: [] })),
      {
        note: `gemini model discovery failed (${reason}); showing built-in list`,
      },
    );
    return this.catalogCache;
  }
}
