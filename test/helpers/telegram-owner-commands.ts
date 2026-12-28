/**
 * Telegram 어댑터 테스트용 — 예전 옵션 모양(`grants`·`bypass`·`structure`·`projects`)의 대역을 실제 소유자 명령
 * 서비스(`OwnerCommandService`)로 감싼다. 어댑터는 이제 서비스 하나만 받는다(명령 통합 D1). 테스트가 보던 저장소
 * 호출(`use`·`create` 등)은 그대로 대역에 닿는다.
 */
import { OwnerCommandService, type OwnerCommandProjects } from "../../src/app/commands/owner-command-service.js";
import type { Locale } from "../../src/contracts/config/locale.js";
import type { BrowserLoginPort } from "../../src/contracts/browser/login-port.js";
import type { ProjectRemoval } from "../../src/contracts/commands/owner-commands.js";
import type { StructureReviewAdmin } from "../../src/contracts/projects/structure-review.js";
import type { GrantAdmin } from "../../src/contracts/security/path-grants.js";
import type { SessionBypassAdmin } from "../../src/contracts/security/session-bypass.js";
import type { BuiltinSkillAdmin } from "../../src/contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin } from "../../src/contracts/skills/draft-admin.js";
import type { TelegramAdapterOptions } from "../../src/adapters/channels/telegram/adapter.js";
import type { StructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { noopRemoval, storeRemoval } from "./project-removal.js";

/** 예전 `projects` 옵션 모양 — `create` 는 만들고 묶기까지 한 번에 했다. */
export type LegacyProjects = {
  list(): string[];
  resolve(channelKey: string): string | undefined;
  use(channelKey: string, name: string): boolean;
  create(
    channelKey: string,
    name: string,
    seed: { tone?: string; purpose?: string },
  ): { ok: true } | { ok: false; reason: string };
  delete?(name: string): { ok: true; archivedTo?: string } | { ok: false; reason: string };
};

export type LegacyOwnerCommandStores = {
  /** 프로젝트 삭제의 실제 의미(이동 + 정리). 대역에서 1회 호출을 세는 데 쓴다. */
  removeProject?: ProjectRemoval;
  grants?: GrantAdmin;
  bypass?: SessionBypassAdmin;
  /** The project browser behind `/browser login|clear` (T-1471). */
  browserLogin?: BrowserLoginPort;
  structure?: StructureReviewAdmin;
  projects?: LegacyProjects;
  /** `/skills` 와 초안 버튼 뒤의 초안 서비스 (T-067). */
  skills?: SkillDraftAdmin;
  builtinSkills?: BuiltinSkillAdmin;
  /** 새 프로젝트의 첫 실행 메시지 (T-162). 없으면 만들기 결과에 `kickoff` 가 없다. */
  projectKickoff?: (name: string) => string;
};

/**
 * 서비스는 만들기(`createProject`) 다음에 묶기(`setBinding`)를 부른다. 예전 대역의 `create` 는 둘을 한 번에 했으므로
 * 만들기에서 `create(channelKey, name, seed)` 를 부르고 이어지는 묶기는 넘긴다. 채널 키는 어댑터가 메시지마다
 * 묶인 프로젝트를 물을 때(`resolveProject`) 쓴 키다.
 */
function projectsFrom(legacy: LegacyProjects): { projects: OwnerCommandProjects; resolve: (key: string) => string | undefined } {
  let lastKey = "";
  const justCreated = new Set<string>();
  const resolve = (key: string): string | undefined => {
    lastKey = key;
    return legacy.resolve(key);
  };
  const projects: OwnerCommandProjects = {
    listProjectNames: () => ({ ok: true as const, value: legacy.list() }),
    resolveBinding: resolve,
    setBinding: (key, name) => {
      if (justCreated.delete(name)) return true;
      return legacy.use(key, name);
    },
    createProject: (params) => {
      const seed: { tone?: string; purpose?: string } = {};
      if (params.tone !== undefined) seed.tone = params.tone;
      if (params.purpose !== undefined) seed.purpose = params.purpose;
      const created = legacy.create(lastKey, params.name, seed);
      if (created.ok) justCreated.add(params.name);
      return created as never;
    },
    deleteProject: (name) => (legacy.delete ? legacy.delete(name) : { ok: false, reason: `project not found: ${name}` }) as never,
    readProjectFile: () => undefined,
  };
  return { projects, resolve };
}

/** 예전 옵션을 `ownerCommands`·`resolveProject` 로 바꾼다. 나머지 옵션은 그대로 둔다. */
export function withOwnerCommands<T extends LegacyOwnerCommandStores & { logger?: StructuredLogger }>(
  locale: Locale,
  options: T,
): Omit<T, keyof LegacyOwnerCommandStores> & Pick<TelegramAdapterOptions, "ownerCommands" | "resolveProject"> {
  const { grants, bypass, browserLogin, structure, projects, removeProject, skills, builtinSkills, projectKickoff, ...rest } = options;
  const wrapped = projects ? projectsFrom(projects) : undefined;
  const ownerCommands = new OwnerCommandService({
    locale,
    ...(grants ? { grants } : {}),
    ...(bypass ? { bypass } : {}),
    ...(structure ? { structure } : {}),
    ...(browserLogin ? { browserLogin } : {}),
    ...(wrapped ? { projects: wrapped.projects } : {}),
    // Required by the service: without an injected one, deletion is the store's folder move (the old default).
    removeProject: removeProject ?? (wrapped ? storeRemoval(wrapped.projects) : noopRemoval),
    ...(skills ? { skills } : {}),
    ...(builtinSkills ? { builtinSkills } : {}),
    ...(projectKickoff ? { projectKickoff } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return {
    ...rest,
    ownerCommands,
    ...(wrapped ? { resolveProject: wrapped.resolve } : {}),
  };
}
