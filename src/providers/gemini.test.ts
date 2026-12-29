import { describe, it, expect } from "vitest";
import {
  GeminiProvider,
  buildArgs,
  extractResponse,
  classifyError,
  describeKnownGeminiError,
  interpretGeminiResult,
  parseGeminiCatalog,
  parseGeminiHelp,
} from "./gemini.js";
import { readFileSync } from "node:fs";

const fixture = (name: string) =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf-8");

describe("buildArgs", () => {
  it("emits -p with empty string, --skip-trust, and --output-format json by default", () => {
    const args = buildArgs({ cwd: "/tmp" });
    expect(args).toEqual(["-p", "", "--skip-trust", "--output-format", "json"]);
  });

  it("appends -m <model> when model is set", () => {
    const args = buildArgs({ cwd: "/tmp", model: "gemini-2.5-pro" });
    expect(args).toEqual([
      "-p",
      "",
      "--skip-trust",
      "--output-format",
      "json",
      "-m",
      "gemini-2.5-pro",
    ]);
  });

  it("ignores newSessionId and passes --resume when resumeSessionId is set", () => {
    expect(
      buildArgs({
        cwd: "/tmp",
        newSessionId: "11111111-1111-1111-1111-111111111111",
      }),
    ).toEqual(["-p", "", "--skip-trust", "--output-format", "json"]);

    expect(
      buildArgs({
        cwd: "/tmp",
        resumeSessionId: "22222222-2222-2222-2222-222222222222",
      }),
    ).toEqual([
      "-p",
      "",
      "--skip-trust",
      "--output-format",
      "json",
      "--resume",
      "22222222-2222-2222-2222-222222222222",
    ]);
  });

  it("ignores effort (gemini has no effort flag)", () => {
    const args = buildArgs({ cwd: "/tmp", effort: "high" });
    expect(args).toEqual(["-p", "", "--skip-trust", "--output-format", "json"]);
  });

  it("always includes --skip-trust to bypass the CLI 0.32 trusted-folder gate", () => {
    // Without --skip-trust, gemini CLI 0.32+ exits 55 in any directory the
    // user has not interactively acknowledged as trusted, blocking planpong
    // in fresh repos, temp dirs, and CI shells. Pin the flag's presence so
    // a refactor of buildArgs cannot silently regress it.
    expect(buildArgs({ cwd: "/tmp" })).toContain("--skip-trust");
    expect(buildArgs({ cwd: "/tmp", model: "gemini-2.5-pro" })).toContain(
      "--skip-trust",
    );
  });
});

describe("extractResponse", () => {
  it("returns the response field and sessionId on success", () => {
    const stdout = JSON.stringify({
      session_id: "abc",
      response: "hello world",
      stats: {},
    });
    expect(extractResponse(stdout)).toEqual({
      ok: true,
      text: "hello world",
      sessionId: "abc",
    });
  });

  it("returns ok:false with the error message when envelope has error", () => {
    const stdout = JSON.stringify({
      session_id: "abc",
      error: { type: "Error", message: "auth required", code: 41 },
    });
    expect(extractResponse(stdout)).toEqual({
      ok: false,
      message: "auth required",
      code: 41,
    });
  });

  it("returns ok:false with parse-failure marker on non-JSON stdout", () => {
    expect(extractResponse("not json at all")).toEqual({
      ok: false,
      message: "could not parse gemini JSON envelope",
      code: undefined,
    });
  });

  it("returns ok:false when envelope lacks both response and error", () => {
    const stdout = JSON.stringify({ session_id: "abc" });
    expect(extractResponse(stdout)).toEqual({
      ok: false,
      message: "gemini envelope missing response and error fields",
      code: undefined,
    });
  });
});

describe("classifyError", () => {
  it("classifies empty stderr + non-zero exit as fatal", () => {
    const err = classifyError("", 1);
    expect(err.kind).toBe("fatal");
    expect(err.exitCode).toBe(1);
  });

  it("includes stderr substring in message when present", () => {
    const err = classifyError("auth not configured", 41);
    expect(err.kind).toBe("fatal");
    expect(err.message).toContain("auth not configured");
    expect(err.exitCode).toBe(41);
  });

  it("never emits capability kind (v1: gemini never requests a schema)", () => {
    const err = classifyError("unknown flag --json-schema", 2);
    expect(err.kind).toBe("fatal");
  });
});

describe("GeminiProvider", () => {
  it("name is 'gemini'", () => {
    expect(new GeminiProvider().name).toBe("gemini");
  });

  it("getModels returns gemini-2.5-pro first as the fallback default", () => {
    const models = new GeminiProvider().getModels();
    expect(models[0]).toBe("gemini-2.5-pro");
    expect(models).toContain("gemini-3.5-flash");
    expect(models).toContain("gemini-3.1-flash-lite");
  });

  it("getEffortLevels returns ['default'] (no native effort flag)", () => {
    expect(new GeminiProvider().getEffortLevels()).toEqual(["default"]);
  });

  it("checkStructuredOutputSupport returns false without invoking the CLI", async () => {
    const provider = new GeminiProvider();
    const supported = await provider.checkStructuredOutputSupport();
    expect(supported).toBe(false);
  });

  it("markNonCapable does not throw and keeps support false", async () => {
    const provider = new GeminiProvider();
    provider.markNonCapable();
    expect(await provider.checkStructuredOutputSupport()).toBe(false);
  });

  it("invoke throws when both newSessionId and resumeSessionId are set", async () => {
    const provider = new GeminiProvider();
    await expect(
      provider.invoke("hi", {
        cwd: "/tmp",
        newSessionId: "11111111-1111-1111-1111-111111111111",
        resumeSessionId: "22222222-2222-2222-2222-222222222222",
      }),
    ).rejects.toThrow(
      "gemini provider: newSessionId and resumeSessionId are mutually exclusive",
    );
  });
});

describe("describeKnownGeminiError", () => {
  it("names the rejection and quotes the provider reason verbatim", () => {
    const msg = describeKnownGeminiError(fixture("gemini-ineligible.stderr.txt"));
    expect(msg).toContain("IneligibleTierError: UNSUPPORTED_CLIENT");
    expect(msg).toContain(
      "Provider reason: This client is no longer supported for Gemini Code Assist for individuals.",
    );
    expect(msg).toContain("set reviewer.provider to agy, claude, or codex");
  });

  it("returns null for unrelated errors", () => {
    expect(describeKnownGeminiError("some other failure")).toBeNull();
  });
});

describe("interpretGeminiResult", () => {
  it("captured tier rejection: fatal with the provider reason, not the envelope-parse message", () => {
    const r = interpretGeminiResult({
      stdout: fixture("gemini-ineligible.stdout.txt"),
      stderr: fixture("gemini-ineligible.stderr.txt"),
      exitCode: 1,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("fatal");
    expect(r.error.message).toContain("UNSUPPORTED_CLIENT");
    expect(r.error.message).not.toContain("could not parse gemini JSON envelope");
  });

  it("envelope error message is used as evidence", () => {
    const stdout = JSON.stringify({ session_id: "s", error: { type: "x", message: "quota exceeded", code: 429 } });
    const r = interpretGeminiResult({ stdout, stderr: "", exitCode: 1 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toContain("quota exceeded");
    expect(r.error.exitCode).toBe(429);
  });

  it("successful envelope returns the response and sessionId", () => {
    const stdout = JSON.stringify({ session_id: "s", response: "hi" });
    expect(interpretGeminiResult({ stdout, stderr: "", exitCode: 0 })).toEqual({
      ok: true,
      output: "hi",
      sessionId: "s",
    });
  });
});

describe("parseGeminiCatalog", () => {
  it("parses captured gemini models -o json and omits auto", () => {
    const parsed = parseGeminiCatalog(fixture("gemini-models.json"));
    expect(parsed).toEqual({
      ok: true,
      models: [
        { id: "gemini-2.5-pro", efforts: [] },
        { id: "gemini-3.5-flash", efforts: [] },
        { id: "gemini-3.1-flash-lite", efforts: [] },
      ],
    });
  });

  it("rejects non-JSON and empty catalogs", () => {
    expect(parseGeminiCatalog("bad")).toEqual({
      ok: false,
      reason: "output was not JSON",
    });
    expect(parseGeminiCatalog(JSON.stringify([{ modelId: "auto" }]))).toEqual({
      ok: false,
      reason: "catalog listed no models",
    });
  });
});

describe("parseGeminiHelp", () => {
  it("detects --session-id support", () => {
    expect(parseGeminiHelp("  --session-id  Start a new session")).toEqual({
      supportsUuidResume: true,
    });
    expect(parseGeminiHelp("  --resume  Resume a session")).toEqual({
      supportsUuidResume: false,
    });
  });
});
