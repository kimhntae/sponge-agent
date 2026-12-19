import { fileURLToPath } from "node:url";
import type { ContextBlockPrompts } from "../../src/app/projects/project-context-service.js";
import { loadPromptTemplates, type PromptTemplates } from "../../src/platform/prompts/loader.js";

/** The repository's `prompts/` folder — the files the Gateway reads at startup. */
export const PROMPTS_DIR = fileURLToPath(new URL("../../prompts", import.meta.url));

let cached: PromptTemplates | undefined;

/** The real prompt templates, read once per test file. */
export function realPrompts(): PromptTemplates {
  cached ??= loadPromptTemplates(PROMPTS_DIR);
  return cached;
}

/** The block sentences `ProjectContextService` takes, from the real prompt files. */
export function realBlockPrompts(): ContextBlockPrompts {
  const prompts = realPrompts();
  return { sharedProjectsUsage: prompts.sharedProjectsUsage.body, projectHealth: prompts.projectHealth };
}
