/**
 * contracts/copy/catalogs.ts — Every display string, by language.
 *
 * Copy lives in `contracts/copy/<locale>/<namespace>.json`, one namespace per copy facade (`*-text.ts`).
 * The Korean folder is the reference shape (`Catalog = typeof ko`): another language that misses a namespace
 * or a key does not compile, and `CATALOGS` must hold every language in the registry
 * (`contracts/config/locale.ts`). Extra keys and placeholder mismatches are invisible to the compiler;
 * `test/tooling/copy-files-shape.test.ts` catches them.
 *
 * Adding a language: copy `en/` to `<code>/`, translate it, then add one import block and one `CATALOGS`
 * entry here (and the registry entry).
 */
import type { Locale } from "../config/locale.js";
import koClaudecode from "./ko/claudecode.json" with { type: "json" };
import koCli from "./ko/cli.json" with { type: "json" };
import koCommand from "./ko/command.json" with { type: "json" };
import koConfigFile from "./ko/config-file.json" with { type: "json" };
import koCron from "./ko/cron.json" with { type: "json" };
import koCronTool from "./ko/cron-tool.json" with { type: "json" };
import koCronSchedule from "./ko/cron-schedule.json" with { type: "json" };
import koExhaustion from "./ko/exhaustion.json" with { type: "json" };
import koGateway from "./ko/gateway.json" with { type: "json" };
import koHandler from "./ko/handler.json" with { type: "json" };
import koLanguage from "./ko/language.json" with { type: "json" };
import koObservability from "./ko/observability.json" with { type: "json" };
import koOwnerCommand from "./ko/owner-command.json" with { type: "json" };
import koProjectHealth from "./ko/project-health.json" with { type: "json" };
import koProjectSeed from "./ko/project-seed.json" with { type: "json" };
import koPathGrants from "./ko/path-grants.json" with { type: "json" };
import koProtectedSet from "./ko/protected-set.json" with { type: "json" };
import koRuntime from "./ko/runtime.json" with { type: "json" };
import koSecurityAudit from "./ko/security-audit.json" with { type: "json" };
import koSecret from "./ko/secret.json" with { type: "json" };
import koSetup from "./ko/setup.json" with { type: "json" };
import koSkillDraft from "./ko/skill-draft.json" with { type: "json" };
import koSkillError from "./ko/skill-error.json" with { type: "json" };
import koSkillTool from "./ko/skill-tool.json" with { type: "json" };
import koSponge from "./ko/sponge.json" with { type: "json" };
import koStructureReview from "./ko/structure-review.json" with { type: "json" };
import koSystemJobs from "./ko/system-jobs.json" with { type: "json" };
import koTelegram from "./ko/telegram.json" with { type: "json" };
import koUserProfile from "./ko/user-profile.json" with { type: "json" };
import koWizardValidation from "./ko/wizard-validation.json" with { type: "json" };
import enClaudecode from "./en/claudecode.json" with { type: "json" };
import enCli from "./en/cli.json" with { type: "json" };
import enCommand from "./en/command.json" with { type: "json" };
import enConfigFile from "./en/config-file.json" with { type: "json" };
import enCron from "./en/cron.json" with { type: "json" };
import enCronTool from "./en/cron-tool.json" with { type: "json" };
import enCronSchedule from "./en/cron-schedule.json" with { type: "json" };
import enExhaustion from "./en/exhaustion.json" with { type: "json" };
import enGateway from "./en/gateway.json" with { type: "json" };
import enHandler from "./en/handler.json" with { type: "json" };
import enLanguage from "./en/language.json" with { type: "json" };
import enObservability from "./en/observability.json" with { type: "json" };
import enOwnerCommand from "./en/owner-command.json" with { type: "json" };
import enProjectHealth from "./en/project-health.json" with { type: "json" };
import enProjectSeed from "./en/project-seed.json" with { type: "json" };
import enPathGrants from "./en/path-grants.json" with { type: "json" };
import enProtectedSet from "./en/protected-set.json" with { type: "json" };
import enRuntime from "./en/runtime.json" with { type: "json" };
import enSecurityAudit from "./en/security-audit.json" with { type: "json" };
import enSecret from "./en/secret.json" with { type: "json" };
import enSetup from "./en/setup.json" with { type: "json" };
import enSkillDraft from "./en/skill-draft.json" with { type: "json" };
import enSkillError from "./en/skill-error.json" with { type: "json" };
import enSkillTool from "./en/skill-tool.json" with { type: "json" };
import enSponge from "./en/sponge.json" with { type: "json" };
import enStructureReview from "./en/structure-review.json" with { type: "json" };
import enSystemJobs from "./en/system-jobs.json" with { type: "json" };
import enTelegram from "./en/telegram.json" with { type: "json" };
import enUserProfile from "./en/user-profile.json" with { type: "json" };
import enWizardValidation from "./en/wizard-validation.json" with { type: "json" };

const ko = {
  claudecode: koClaudecode,
  cli: koCli,
  command: koCommand,
  configFile: koConfigFile,
  cron: koCron,
  cronTool: koCronTool,
  cronSchedule: koCronSchedule,
  exhaustion: koExhaustion,
  gateway: koGateway,
  handler: koHandler,
  language: koLanguage,
  observability: koObservability,
  ownerCommand: koOwnerCommand,
  pathGrants: koPathGrants,
  projectHealth: koProjectHealth,
  projectSeed: koProjectSeed,
  protectedSet: koProtectedSet,
  runtime: koRuntime,
  securityAudit: koSecurityAudit,
  secret: koSecret,
  setup: koSetup,
  skillDraft: koSkillDraft,
  skillError: koSkillError,
  skillTool: koSkillTool,
  sponge: koSponge,
  structureReview: koStructureReview,
  systemJobs: koSystemJobs,
  telegram: koTelegram,
  userProfile: koUserProfile,
  wizardValidation: koWizardValidation,
};

export type Catalog = typeof ko;

const en: Catalog = {
  claudecode: enClaudecode,
  cli: enCli,
  command: enCommand,
  configFile: enConfigFile,
  cron: enCron,
  cronTool: enCronTool,
  cronSchedule: enCronSchedule,
  exhaustion: enExhaustion,
  gateway: enGateway,
  handler: enHandler,
  language: enLanguage,
  observability: enObservability,
  ownerCommand: enOwnerCommand,
  pathGrants: enPathGrants,
  projectHealth: enProjectHealth,
  projectSeed: enProjectSeed,
  protectedSet: enProtectedSet,
  runtime: enRuntime,
  securityAudit: enSecurityAudit,
  secret: enSecret,
  setup: enSetup,
  skillDraft: enSkillDraft,
  skillError: enSkillError,
  skillTool: enSkillTool,
  sponge: enSponge,
  structureReview: enStructureReview,
  systemJobs: enSystemJobs,
  telegram: enTelegram,
  userProfile: enUserProfile,
  wizardValidation: enWizardValidation,
};

export const CATALOGS = { ko, en } satisfies Record<Locale, Catalog>;
