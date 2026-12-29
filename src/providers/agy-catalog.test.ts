import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";

const execaMock = vi.fn();
vi.mock("execa", () => ({ execa: (...args: unknown[]) => execaMock(...args) }));

const { AgyProvider } = await import("./agy.js");

const CATALOG_TSV = readFileSync(
  new URL("./__fixtures__/agy-models.tsv", import.meta.url),
  "utf-8",
);

describe("AgyProvider.getModelCatalog", () => {
  beforeEach(() => execaMock.mockReset());

  it("returns a live grouped catalog from agy models", async () => {
    execaMock.mockResolvedValue({ exitCode: 0, stdout: CATALOG_TSV });
    const catalog = await new AgyProvider().getModelCatalog();
    expect(catalog.source).toBe("live");
    expect(catalog.note).toBeUndefined();
    expect(catalog.models).toHaveLength(8);
    expect(catalog.models[0]).toEqual({
      id: "gemini-4-neon",
      efforts: ["low", "medium", "high", "xhigh"],
    });
    expect(catalog.efforts).toEqual(["low", "medium", "high"]);
    expect(catalog.allEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(execaMock).toHaveBeenCalledWith(
      "agy",
      ["models"],
      expect.objectContaining({ timeout: 10_000, reject: false }),
    );
  });

  it("falls back to the built-in list with a note on non-zero exit", async () => {
    execaMock.mockResolvedValue({ exitCode: 1, stdout: "" });
    const catalog = await new AgyProvider().getModelCatalog();
    expect(catalog.source).toBe("static");
    expect(catalog.note).toBe("agy model discovery failed (exit 1); showing built-in list");
    expect(catalog.models.map((m) => m.id)).toContain("gemini-4-neon");
  });

  it("falls back when agy is not installed (ENOENT)", async () => {
    execaMock.mockResolvedValue({
      failed: true,
      code: "ENOENT",
      exitCode: undefined,
      timedOut: false,
    });
    const catalog = await new AgyProvider().getModelCatalog();
    expect(catalog.source).toBe("static");
    expect(catalog.note).toBe(
      "agy model discovery failed (could not run agy (ENOENT)); showing built-in list",
    );
  });

  it("falls back with 'timed out' when timeout fires", async () => {
    execaMock.mockResolvedValue({ failed: true, timedOut: true, exitCode: undefined });
    const catalog = await new AgyProvider().getModelCatalog();
    expect(catalog.note).toContain("(timed out)");
  });

  it("caches the catalog per instance", async () => {
    execaMock.mockResolvedValue({ exitCode: 0, stdout: CATALOG_TSV });
    const provider = new AgyProvider();
    await provider.getModelCatalog();
    await provider.getModelCatalog();
    expect(execaMock).toHaveBeenCalledTimes(1);
  });
});
