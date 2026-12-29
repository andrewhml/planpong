import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";

const execaMock = vi.fn();
vi.mock("execa", () => ({ execa: (...args: unknown[]) => execaMock(...args) }));

const { GeminiProvider } = await import("./gemini.js");

const CATALOG_JSON = readFileSync(
  new URL("./__fixtures__/gemini-models.json", import.meta.url),
  "utf-8",
);

describe("GeminiProvider.getModelCatalog", () => {
  beforeEach(() => execaMock.mockReset());

  it("returns a live catalog from gemini models -o json, omitting 'auto'", async () => {
    execaMock.mockResolvedValue({ exitCode: 0, stdout: CATALOG_JSON });
    const catalog = await new GeminiProvider().getModelCatalog();
    expect(catalog.source).toBe("live");
    expect(catalog.note).toBeUndefined();
    expect(catalog.models).toEqual([
      { id: "gemini-2.5-pro", efforts: [] },
      { id: "gemini-3.5-flash", efforts: [] },
      { id: "gemini-3.1-flash-lite", efforts: [] },
    ]);
    expect(execaMock).toHaveBeenCalledWith(
      "gemini",
      ["models", "-o", "json"],
      expect.objectContaining({ timeout: 15_000, reject: false }),
    );
  });

  it("falls back to the built-in list on non-zero exit", async () => {
    execaMock.mockResolvedValue({ exitCode: 1, stdout: "" });
    const catalog = await new GeminiProvider().getModelCatalog();
    expect(catalog.source).toBe("static");
    expect(catalog.note).toBe(
      "gemini model discovery failed (exit 1); showing built-in list",
    );
    expect(catalog.models.map((m) => m.id)).toContain("gemini-2.5-pro");
  });

  it("falls back with the parse reason on malformed output", async () => {
    execaMock.mockResolvedValue({ exitCode: 0, stdout: "not json" });
    const catalog = await new GeminiProvider().getModelCatalog();
    expect(catalog.source).toBe("static");
    expect(catalog.note).toContain("output was not JSON");
  });

  it("falls back when gemini is not installed (ENOENT)", async () => {
    execaMock.mockResolvedValue({
      failed: true,
      code: "ENOENT",
      exitCode: undefined,
      timedOut: false,
    });
    const catalog = await new GeminiProvider().getModelCatalog();
    expect(catalog.note).toBe(
      "gemini model discovery failed (could not run gemini (ENOENT)); showing built-in list",
    );
  });

  it("caches the catalog per instance", async () => {
    execaMock.mockResolvedValue({ exitCode: 0, stdout: CATALOG_JSON });
    const provider = new GeminiProvider();
    await provider.getModelCatalog();
    await provider.getModelCatalog();
    expect(execaMock).toHaveBeenCalledTimes(1);
  });
});

describe("GeminiProvider.invoke session resumption gating", () => {
  beforeEach(() => execaMock.mockReset());

  it("returns captured sessionId when gemini --help advertises --session-id (0.72+)", async () => {
    execaMock
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ session_id: "uuid-1234", response: "ok" }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "  --session-id   Start a new session with a manually provided UUID.",
        stderr: "",
      });

    const r = await new GeminiProvider().invoke("hello", { cwd: "/tmp" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionId).toBe("uuid-1234");
  });

  it("omits sessionId when gemini --help lacks --session-id (legacy 0.32)", async () => {
    execaMock
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ session_id: "uuid-1234", response: "ok" }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "  -r, --resume   Resume a previous session.",
        stderr: "",
      });

    const r = await new GeminiProvider().invoke("hello", { cwd: "/tmp" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionId).toBeUndefined();
  });
});
