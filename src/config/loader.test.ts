import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./loader.js";

function withConfig(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "planpong-loader-test-"));
  writeFileSync(join(dir, "planpong.yaml"), yaml, "utf-8");
  return dir;
}

describe("loadConfig provider configs", () => {
  it("loads agy as planner or reviewer with model and effort without warnings", () => {
    const cwd = withConfig(`
planner:
  provider: agy
  model: gemini-4-neon
  effort: high
reviewer:
  provider: agy
  model: gemini-helium
  effort: xhigh
`);
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const config = loadConfig({ cwd });
    expect(config.planner).toEqual({
      provider: "agy",
      model: "gemini-4-neon",
      effort: "high",
    });
    expect(config.reviewer).toEqual({
      provider: "agy",
      model: "gemini-helium",
      effort: "xhigh",
    });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("loads gemini as reviewer without emitting the legacy session-resumption warning", () => {
    const cwd = withConfig(`
planner:
  provider: claude
reviewer:
  provider: gemini
`);
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const config = loadConfig({ cwd });
    expect(config.reviewer.provider).toBe("gemini");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
