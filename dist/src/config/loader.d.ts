import { type PlanpongConfig } from "../schemas/config.js";
/**
 * Search upward from `cwd` for a config file path.
 * Returns the absolute path or null if no file is found.
 */
export declare function findConfigPath(cwd: string): string | null;
export interface LoadConfigOptions {
    cwd: string;
    /** CLI overrides — sparse, merged on top of file + defaults */
    overrides?: Partial<{
        plannerProvider: string;
        plannerModel: string;
        plannerEffort: string;
        reviewerProvider: string;
        reviewerModel: string;
        reviewerEffort: string;
        plansDir: string;
        maxRounds: number;
        autonomous: boolean;
        revisionMode: "edits" | "full";
        plannerMode: "inline" | "external";
    }>;
}
export declare function loadConfig(options: LoadConfigOptions): PlanpongConfig;
/**
 * The config a review session runs under: the current planpong.yaml
 * (for settings not captured at start), overlaid with what the session
 * fixed at start_review: planner, reviewer, and max_rounds. Every MCP tool
 * after start_review must use this rather than loadConfig alone, or
 * start-time overrides are lost.
 */
export declare function loadSessionConfig(cwd: string, session: {
    planner: PlanpongConfig["planner"];
    reviewer: PlanpongConfig["reviewer"];
    maxRounds?: number;
}): PlanpongConfig;
