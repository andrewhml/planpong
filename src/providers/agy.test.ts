import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  AgyProvider,
  buildArgs,
  classifyError,
  extractAgyEnvelopeError,
  interpretAgyResult,
  parseAgyCatalog,
  parseAgyHelp,
  resolveEffortArgs,
} from "./agy.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf-8");

const HELP_WITH_ALL = [
  "Usage of antigravity:",
  "  --disable-slash-commands        Disable slash command and skill expansion in print mode",
  "  --effort                        Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)",
  "  --json-schema                   Optional JSON schema string or path to a schema file to enforce structured output",
  "  --model                         Model for the current CLI session",
  "  --output-format                 Output format for print mode (text, json, stream-json) (default text)",
  "  --resume                        Alias for --conversation",
].join("\n");

const HELP_MINIMAL = [
  "  --model                         Model for the current CLI session",
  "  --output-format                 Output format for print mode",
].join("\n");

describe("parseAgyHelp", () => {
  it("detects --json-schema, --disable-slash-commands, and pipe-delimited --effort values", () => {
    expect(parseAgyHelp(HELP_WITH_ALL)).toEqual({
      supportsJsonSchema: true,
      supportsDisableSlashCommands: true,
      supportsEffort: true,
      advertisedEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    });
  });

  it("reports false/null when optional flags are absent", () => {
    expect(parseAgyHelp(HELP_MINIMAL)).toEqual({
      supportsJsonSchema: false,
      supportsDisableSlashCommands: false,
      supportsEffort: false,
      advertisedEfforts: null,
    });
  });
});

describe("resolveEffortArgs", () => {
  const current = parseAgyHelp(HELP_WITH_ALL);

  it("passes --effort when set and advertised", () => {
    expect(resolveEffortArgs("xhigh", current)).toEqual({ args: ["--effort", "xhigh"] });
    expect(resolveEffortArgs("none", current)).toEqual({ args: ["--effort", "none"] });
  });

  it("omits --effort when unset or 'default'", () => {
    expect(resolveEffortArgs(undefined, current)).toEqual({ args: [] });
    expect(resolveEffortArgs("default", current)).toEqual({ args: [] });
  });

  it("omits with a warning when CLI lacks --effort", () => {
    const r = resolveEffortArgs("high", parseAgyHelp(HELP_MINIMAL));
    expect(r.args).toEqual([]);
    expect(r.warning).toMatch(/does not support --effort; ignoring effort=high/);
  });

  it("omits with a warning when value is not advertised", () => {
    const r = resolveEffortArgs("ultra", current);
    expect(r.args).toEqual([]);
    expect(r.warning).toContain("Valid values: none, low, medium, high, xhigh, max");
  });
});

describe("parseAgyCatalog", () => {
  it("groups effort-suffixed models from captured agy models TSV into base slugs with sorted efforts", () => {
    const parsed = parseAgyCatalog(fixture("agy-models.tsv"));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.models).toEqual([
      { id: "gemini-4-neon", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-carbon", efforts: ["low", "medium", "high"] },
      { id: "gemini-helium", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-pro-orchestrator-neon", efforts: [] },
      { id: "gemini-pro-orchestrator", efforts: [] },
      { id: "claude-opus-5-5", efforts: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-5", efforts: ["low", "medium", "high"] },
    ]);
  });

  it("also parses space-padded TTY columns and strips ANSI/carriage-return spinner noise", () => {
    const raw =
      "\r\x1b[2KFetching available models...\r" +
      "gemini-4-neon-xhigh   Gemini Neon (XHigh)\n" +
      "gemini-4-neon-low     Gemini Neon (Low)\n" +
      "gemini-pro-orchestrator-neon  Orchestrator (Neon)\n";
    const parsed = parseAgyCatalog(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.models).toEqual([
      { id: "gemini-4-neon", efforts: ["low", "xhigh"] },
      { id: "gemini-pro-orchestrator-neon", efforts: [] },
    ]);
  });

  it("returns ok:false on empty or unparseable output", () => {
    expect(parseAgyCatalog("")).toEqual({
      ok: false,
      reason: "catalog listed no models",
    });
    expect(parseAgyCatalog("Fetching available models...\n")).toEqual({
      ok: false,
      reason: "catalog listed no models",
    });
  });
});

describe("buildArgs", () => {
  it("emits --disable-slash-commands and --output-format json by default (no -p so stdin is read)", () => {
    const args = buildArgs({ cwd: "/tmp" });
    expect(args).toEqual(["--disable-slash-commands", "--output-format", "json"]);
    expect(args).not.toContain("-p");
    expect(args).not.toContain("--print");
  });

  it("includes --model, --effort, --resume, and --json-schema when provided", () => {
    const args = buildArgs(
      {
        cwd: "/tmp",
        model: "gemini-4-neon",
        effort: "xhigh",
        resumeSessionId: "89764fba-0b3f-4159-b644-bec16c4cbac0",
      },
      { schemaFile: "/tmp/schema.json" },
    );
    expect(args).toEqual([
      "--disable-slash-commands",
      "--output-format",
      "json",
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
      "--resume",
      "89764fba-0b3f-4159-b644-bec16c4cbac0",
      "--json-schema",
      "/tmp/schema.json",
    ]);
  });

  it("ignores newSessionId (agy generates its own conversation_id)", () => {
    const args = buildArgs({
      cwd: "/tmp",
      newSessionId: "11111111-1111-1111-1111-111111111111",
    });
    expect(args).toEqual(["--disable-slash-commands", "--output-format", "json"]);
  });

  it("omits --disable-slash-commands when disableSlashCommands is false", () => {
    const args = buildArgs({ cwd: "/tmp" }, { disableSlashCommands: false });
    expect(args).toEqual(["--output-format", "json"]);
  });

  it("uses resolved effortArgs override when supplied", () => {
    const args = buildArgs(
      { cwd: "/tmp", effort: "bogus" },
      { effortArgs: [] },
    );
    expect(args).not.toContain("--effort");
  });
});

describe("extractAgyEnvelopeError", () => {
  it("extracts error string from captured unknown-model error envelope", () => {
    const err = extractAgyEnvelopeError(fixture("agy-unknown-model.stdout.json"));
    expect(err).toContain("nonexistent-model-xyz");
  });

  it("returns null for a successful envelope", () => {
    expect(extractAgyEnvelopeError(fixture("agy-success.stdout.json"))).toBeNull();
  });

  it("returns null for non-JSON output", () => {
    expect(extractAgyEnvelopeError("not json")).toBeNull();
  });
});

describe("interpretAgyResult", () => {
  it("extracts structured_output and conversation_id from captured structured run", () => {
    const r = interpretAgyResult(
      { stdout: fixture("agy-success.stdout.json"), stderr: "", exitCode: 0 },
      true,
    );
    expect(r).toEqual({
      ok: true,
      output: JSON.stringify({ codeword: "ORBIT99", ok: true }),
      sessionId: "89764fba-0b3f-4159-b644-bec16c4cbac0",
    });
  });

  it("extracts plain response and conversation_id in non-structured mode", () => {
    const stdout = JSON.stringify({
      conversation_id: "fdda8390-adf5-489d-939a-5555313ed366",
      status: "SUCCESS",
      response: "OK\n",
    });
    expect(interpretAgyResult({ stdout, stderr: "", exitCode: 0 }, false)).toEqual({
      ok: true,
      output: "OK\n",
      sessionId: "fdda8390-adf5-489d-939a-5555313ed366",
    });
  });

  it("classifies unknown-model error envelope as fatal (not capability)", () => {
    const r = interpretAgyResult(
      { stdout: fixture("agy-unknown-model.stdout.json"), stderr: "", exitCode: 1 },
      true,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("fatal");
    expect(r.error.message).toContain("nonexistent-model-xyz");
  });

  it("classifies model/effort conflict envelope as fatal", () => {
    const stdout = JSON.stringify({
      conversation_id: "",
      status: "ERROR",
      response: "",
      error: 'invalid model selection (--model "gemini-helium-high" --effort "low"): --model gemini-helium-high conflicts with --effort=low',
    });
    const r = interpretAgyResult({ stdout, stderr: "", exitCode: 1 }, true);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("fatal");
    expect(r.error.message).toContain("conflicts with --effort=low");
  });

  it("classifies schema error in structured mode as capability", () => {
    const r = interpretAgyResult(
      {
        stdout: "",
        stderr: "Error: invalid --json-schema: schema is not valid JSON",
        exitCode: 1,
      },
      true,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("capability");
  });

  it("classifies missing structured_output on SUCCESS envelope as capability", () => {
    const stdout = JSON.stringify({
      conversation_id: "abc",
      status: "SUCCESS",
      response: "plain text",
    });
    const r = interpretAgyResult({ stdout, stderr: "", exitCode: 0 }, true);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("capability");
  });

  it("classifies flag-provided-but-not-defined in structured mode as capability", () => {
    expect(
      classifyError("flag provided but not defined: -json-schema", 2, {
        structuredMode: true,
      }).kind,
    ).toBe("capability");
  });

  it("never classifies as capability when structuredMode is false", () => {
    expect(
      classifyError("flag provided but not defined: -foo", 2, {
        structuredMode: false,
      }).kind,
    ).toBe("fatal");
  });
});

describe("AgyProvider", () => {
  it("name is 'agy'", () => {
    expect(new AgyProvider().name).toBe("agy");
  });

  it("getModels lists gemini-4-neon first", () => {
    const models = new AgyProvider().getModels();
    expect(models[0]).toBe("gemini-4-neon");
    expect(models).toContain("gemini-helium");
  });

  it("getEffortLevels returns standard levels", () => {
    expect(new AgyProvider().getEffortLevels()).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it("invoke throws when both newSessionId and resumeSessionId are set", async () => {
    const provider = new AgyProvider();
    await expect(
      provider.invoke("hi", {
        cwd: "/tmp",
        newSessionId: "11111111-1111-1111-1111-111111111111",
        resumeSessionId: "22222222-2222-2222-2222-222222222222",
      }),
    ).rejects.toThrow(
      "agy provider: newSessionId and resumeSessionId are mutually exclusive",
    );
  });
});
