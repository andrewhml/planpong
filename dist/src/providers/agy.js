import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { assertMutuallyExclusiveSessions, buildCatalog, logClassificationFailure, summarizeStderr, } from "./shared.js";
const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"];
const EFFORT_SET = new Set(EFFORT_ORDER);
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;
// Built-in fallback, snapshot of `agy models` taken 2026-12-29 with agy 1.6.4.
// Used when live discovery fails.
const STATIC_MODELS = [
    { id: "gemini-4-neon", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-4-carbon", efforts: ["low", "medium", "high"] },
    { id: "gemini-helium", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-4-hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-pro-orchestrator-neon", efforts: [] },
    { id: "gemini-pro-orchestrator", efforts: [] },
    { id: "claude-opus-5-5", efforts: ["low", "medium", "high"] },
    { id: "claude-sonnet-5-5", efforts: ["low", "medium", "high"] },
];
const MODELS = STATIC_MODELS.map((m) => m.id);
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh"];
/** Pure parse of `agy --help` output. */
export function parseAgyHelp(helpText) {
    const supportsEffort = /--effort\b/.test(helpText);
    let advertisedEfforts = null;
    if (supportsEffort) {
        const block = helpText.split(/--effort\b/)[1]?.split(/\n\s{2}-/)[0] ?? "";
        const listed = block.match(/\(([^)]+)\)/)?.[1];
        if (listed) {
            const values = listed
                .split(/[|,]+/)
                .map((v) => v.trim())
                .filter(Boolean);
            if (values.length > 0)
                advertisedEfforts = values;
        }
    }
    return {
        supportsJsonSchema: helpText.includes("--json-schema"),
        supportsDisableSlashCommands: helpText.includes("--disable-slash-commands"),
        supportsEffort,
        advertisedEfforts,
    };
}
/**
 * Decide whether to pass `--effort`. Drops unknown or unsupported values with
 * a warning rather than sending them to agy, matching claude.ts.
 */
export function resolveEffortArgs(effort, help) {
    if (!effort || effort === "default")
        return { args: [] };
    if (!help.supportsEffort) {
        return {
            args: [],
            warning: `agy CLI does not support --effort; ignoring effort=${effort}. Upgrade agy to enable.`,
        };
    }
    if (help.advertisedEfforts && !help.advertisedEfforts.includes(effort)) {
        return {
            args: [],
            warning: `agy does not accept effort=${effort}; ignoring it. Valid values: ${help.advertisedEfforts.join(", ")}.`,
        };
    }
    return { args: ["--effort", effort] };
}
const emittedWarnings = new Set();
function warnOnce(message) {
    if (emittedWarnings.has(message))
        return;
    emittedWarnings.add(message);
    process.stderr.write(`[planpong] ${message}\n`);
}
function sortEfforts(efforts) {
    return [...efforts].sort((a, b) => {
        const ia = EFFORT_ORDER.indexOf(a);
        const ib = EFFORT_ORDER.indexOf(b);
        if (ia === -1 && ib === -1)
            return a.localeCompare(b);
        if (ia === -1)
            return 1;
        if (ib === -1)
            return -1;
        return ia - ib;
    });
}
/**
 * Parse `agy models` stdout into grouped base models with effort levels.
 *
 * When piped, `agy models` emits tab-separated lines `<slug>\t<Display Name>`
 * (and space-padded columns on a TTY). Effort variants such as
 * `gemini-4-neon-xhigh\tGemini Neon (XHigh)` are grouped into base model
 * `gemini-4-neon` with `efforts: ["low", "medium", "high", "xhigh"]`, which
 * `agy --model gemini-4-neon --effort xhigh` accepts natively.
 */
export function parseAgyCatalog(stdout) {
    const cleaned = stdout.replace(ANSI_PATTERN, "").replace(/\r/g, "\n");
    const groups = new Map();
    const order = [];
    for (const rawLine of cleaned.split("\n")) {
        const line = rawLine.trim();
        if (!line)
            continue;
        let slug = "";
        let displayName = "";
        if (line.includes("\t")) {
            const [first, ...rest] = line.split("\t");
            slug = first.trim();
            displayName = rest.join(" ").trim();
        }
        else {
            const parts = line.split(/\s{2,}/);
            if (parts.length < 2)
                continue;
            slug = parts[0].trim();
            displayName = parts.slice(1).join(" ").trim();
        }
        if (!SLUG_PATTERN.test(slug))
            continue;
        let baseId = slug;
        let effort = null;
        const displayMatch = displayName.match(/\(([^()]+)\)\s*$/);
        if (displayMatch) {
            const candidate = displayMatch[1].trim().toLowerCase();
            if (EFFORT_SET.has(candidate) && slug.toLowerCase().endsWith(`-${candidate}`)) {
                baseId = slug.slice(0, -(candidate.length + 1));
                effort = candidate;
            }
        }
        if (!groups.has(baseId)) {
            groups.set(baseId, new Set());
            order.push(baseId);
        }
        if (effort) {
            groups.get(baseId).add(effort);
        }
    }
    if (order.length === 0) {
        return { ok: false, reason: "catalog listed no models" };
    }
    const models = order.map((id) => ({
        id,
        efforts: sortEfforts([...groups.get(id)]),
    }));
    return { ok: true, models };
}
/**
 * Build argv for `agy` headless mode. Pure function, no I/O.
 *
 * When stdin is piped and `-p`/`--print` is omitted, `agy` automatically runs
 * in print mode reading the prompt from stdin (avoiding shell ARG_MAX limits).
 * `newSessionId` is ignored because `agy` generates its own `conversation_id`
 * returned in the JSON envelope; subsequent rounds pass `--resume <id>`.
 */
export function buildArgs(options, extras = {}) {
    const args = [];
    if (extras.disableSlashCommands !== false) {
        args.push("--disable-slash-commands");
    }
    args.push("--output-format", "json");
    if (options.model) {
        args.push("--model", options.model);
    }
    if (extras.effortArgs && extras.effortArgs.length > 0) {
        args.push(...extras.effortArgs);
    }
    else if (!extras.effortArgs && options.effort && options.effort !== "default") {
        args.push("--effort", options.effort);
    }
    if (options.resumeSessionId) {
        args.push("--resume", options.resumeSessionId);
    }
    if (extras.schemaFile) {
        args.push("--json-schema", extras.schemaFile);
    }
    return args;
}
const ENVELOPE_CAPABILITY_PATTERN = /invalid (?:json )?schema|json-schema|structured output (?:is )?not supported/i;
export function extractAgyEnvelopeError(stdout) {
    let envelope;
    try {
        envelope = JSON.parse(stdout);
    }
    catch {
        return null;
    }
    if (!envelope || typeof envelope !== "object")
        return null;
    const obj = envelope;
    const status = typeof obj.status === "string" ? obj.status.toUpperCase() : "";
    const errStr = typeof obj.error === "string" && obj.error.trim().length > 0 ? obj.error.trim() : null;
    if (status !== "ERROR" && errStr === null)
        return null;
    return errStr ?? `agy reported an error (${status || "ERROR"})`;
}
export function classifyError(evidence, exitCode, overrides = {}) {
    const lower = evidence.toLowerCase();
    const capabilityPatterns = [
        /\bunknown (?:flag|option|argument)\b/,
        /\bflag provided but not defined\b/,
        /\bunrecognized (?:flag|option|argument)\b/,
        /\binvalid --json-schema\b/,
        /\binvalid (?:json )?schema\b/,
        /\bschema is not (?:valid json|supported)\b/,
        /\bstructured output (?:is )?(?:not|isn't) supported\b/,
    ];
    const isCapability = overrides.structuredMode !== false &&
        capabilityPatterns.some((pattern) => pattern.test(lower));
    return {
        kind: isCapability ? "capability" : "fatal",
        message: overrides.message ||
            summarizeStderr(evidence) ||
            `agy exited with code ${exitCode}`,
        exitCode,
        stderr: overrides.stderr ?? evidence,
    };
}
/**
 * Pure interpretation of one `agy --output-format json` run.
 *
 * Envelope shape (verified against agy 1.6.4):
 *   success: { conversation_id, status: "SUCCESS", response, structured_output?, usage }
 *   error:   { conversation_id, status: "ERROR", response: "", error: string, finished_reason: "error" }
 */
export function interpretAgyResult(run, structuredMode) {
    const stdout = (run.stdout ?? "").trim();
    const stderr = run.stderr ?? "";
    if (stdout.length > 0) {
        let envelope;
        let parsedJson = false;
        try {
            envelope = JSON.parse(stdout);
            parsedJson = envelope !== null && typeof envelope === "object";
        }
        catch {
            parsedJson = false;
        }
        if (parsedJson) {
            const obj = envelope;
            const envelopeError = extractAgyEnvelopeError(stdout);
            if (envelopeError !== null) {
                const evidence = `${envelopeError}\n${stderr}`;
                const isSchemaProblem = structuredMode && ENVELOPE_CAPABILITY_PATTERN.test(evidence);
                return {
                    ok: false,
                    error: {
                        kind: isSchemaProblem ? "capability" : "fatal",
                        message: envelopeError.replace(/\n/g, "; ").slice(0, 800),
                        exitCode: run.exitCode,
                        stderr,
                    },
                };
            }
            const sessionId = typeof obj.conversation_id === "string" && obj.conversation_id.length > 0
                ? obj.conversation_id
                : undefined;
            if (structuredMode) {
                if (obj.structured_output !== null &&
                    obj.structured_output !== undefined &&
                    typeof obj.structured_output === "object") {
                    return {
                        ok: true,
                        output: JSON.stringify(obj.structured_output),
                        sessionId,
                    };
                }
                return {
                    ok: false,
                    error: {
                        kind: "capability",
                        message: `agy returned envelope without structured_output field: ${stdout.slice(0, 300)}`,
                        exitCode: run.exitCode,
                        stderr,
                    },
                };
            }
            if (typeof obj.response === "string" && obj.response.length > 0) {
                return { ok: true, output: obj.response, sessionId };
            }
            return {
                ok: false,
                error: {
                    kind: "fatal",
                    message: "agy envelope missing response and error fields",
                    exitCode: run.exitCode,
                    stderr,
                },
            };
        }
    }
    const evidence = [stderr, stdout].filter(Boolean).join("\n");
    return {
        ok: false,
        error: classifyError(evidence, run.exitCode, {
            stderr: stderr || stdout,
            structuredMode,
        }),
    };
}
export class AgyProvider {
    name = "agy";
    capabilityCache = null;
    helpCache = null;
    catalogCache = null;
    probeHelp() {
        if (!this.helpCache) {
            this.helpCache = execa("agy", ["--help"], {
                preferLocal: true,
                timeout: 5_000,
                reject: false,
            })
                .then((r) => parseAgyHelp(`${r.stdout ?? ""}\n${r.stderr ?? ""}`))
                .catch(() => parseAgyHelp(""));
        }
        return this.helpCache;
    }
    async invoke(prompt, options) {
        assertMutuallyExclusiveSessions(this.name, options);
        const help = await this.probeHelp();
        let effortArgs = [];
        if (options.effort && options.effort !== "default") {
            const resolved = resolveEffortArgs(options.effort, help);
            if (resolved.warning)
                warnOnce(resolved.warning);
            effortArgs = resolved.args;
        }
        let schemaFile = null;
        if (options.jsonSchema) {
            schemaFile = join(tmpdir(), `planpong-agy-schema-${randomBytes(6).toString("hex")}.json`);
            try {
                writeFileSync(schemaFile, JSON.stringify(options.jsonSchema));
            }
            catch {
                schemaFile = null;
            }
        }
        const structuredMode = schemaFile !== null;
        const args = buildArgs(options, {
            schemaFile,
            effortArgs,
            disableSlashCommands: help.supportsDisableSlashCommands,
        });
        const start = Date.now();
        try {
            const result = await execa("agy", args, {
                cwd: options.cwd,
                preferLocal: true,
                timeout: options.timeout ?? 600_000,
                reject: false,
                input: prompt,
            });
            const duration = Date.now() - start;
            const exitCode = result.exitCode ?? 1;
            const interpreted = interpretAgyResult({
                stdout: result.stdout,
                stderr: result.stderr,
                exitCode,
            }, structuredMode);
            if (interpreted.ok) {
                return { ...interpreted, duration };
            }
            logClassificationFailure(this.name, interpreted.error.exitCode, interpreted.error.message);
            return { ok: false, error: interpreted.error, duration };
        }
        catch (error) {
            const duration = Date.now() - start;
            const message = error instanceof Error ? error.message : "Unknown error invoking agy";
            return {
                ok: false,
                error: { kind: "fatal", message, exitCode: 1 },
                duration,
            };
        }
        finally {
            if (schemaFile) {
                try {
                    unlinkSync(schemaFile);
                }
                catch {
                    // ignore cleanup failure
                }
            }
        }
    }
    async isAvailable() {
        try {
            const result = await execa("agy", ["--version"], {
                preferLocal: true,
                timeout: 5_000,
                reject: false,
            });
            return result.exitCode === 0;
        }
        catch {
            return false;
        }
    }
    async checkStructuredOutputSupport() {
        if (this.capabilityCache !== null) {
            return this.capabilityCache;
        }
        try {
            const supported = (await this.probeHelp()).supportsJsonSchema;
            this.capabilityCache = supported;
            if (!supported) {
                process.stderr.write("[planpong] Structured output not supported by agy: using prompted parsing\n");
            }
            return supported;
        }
        catch {
            this.capabilityCache = false;
            return false;
        }
    }
    markNonCapable() {
        this.capabilityCache = false;
    }
    getModels() {
        return MODELS;
    }
    getEffortLevels() {
        return EFFORT_LEVELS;
    }
    async getModelCatalog() {
        if (this.catalogCache)
            return this.catalogCache;
        let reason;
        try {
            const result = await execa("agy", ["models"], {
                preferLocal: true,
                timeout: 10_000,
                reject: false,
            });
            if (result.exitCode === 0) {
                const parsed = parseAgyCatalog(result.stdout ?? "");
                if (parsed.ok) {
                    this.catalogCache = buildCatalog("live", parsed.models);
                    return this.catalogCache;
                }
                reason = parsed.reason;
            }
            else {
                reason = result.timedOut
                    ? "timed out"
                    : result.exitCode === undefined
                        ? `could not run agy${result.code ? ` (${result.code})` : ""}`
                        : `exit ${result.exitCode}`;
            }
        }
        catch (error) {
            reason = error instanceof Error ? error.message : "could not run agy";
        }
        this.catalogCache = buildCatalog("static", STATIC_MODELS, {
            note: `agy model discovery failed (${reason}); showing built-in list`,
        });
        return this.catalogCache;
    }
}
//# sourceMappingURL=agy.js.map