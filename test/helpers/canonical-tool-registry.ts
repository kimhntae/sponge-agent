/**
 * 정규 조립 — 프로덕션(`app/bootstrap/session-executor.ts`)과 같은 기능 그룹 구성의 도구 레지스트리.
 *
 * 두 테스트가 같은 조립을 쓴다: `policy-reachability.test.ts`(정책 도달성 — 도구 집합이 KNOWN_TOOL_NAMES 와
 * 같은가)와 `tooling/tool-descriptions-shape.test.ts`(설명문 형식 — 등록되는 도구 전부). 조립 옵션을 한 곳에
 * 두어 둘이 다른 도구 집합을 보는 일이 없게 한다 — 목록을 손으로 또 적으면 새 도구가 한쪽 검사에서 조용히 빠진다.
 *
 * `shellManager`를 주입하지 않아 실제 `PersistentShellManager`가 만들어지지만, 생성자는 unref된 sweep
 * 타이머만 걸 뿐 셸 프로세스를 띄우지 않는다. `listTools()` 역시 정적 정의를 반환하므로 IO 를 일으키지 않는다.
 */
import { createToolRegistry } from "../../src/app/bootstrap/tools.js";
import { claudecode } from "./web-tool-deps.js";
import { SkillDraftStore } from "../../src/platform/skills/draft-store.js";
import type { ToolRegistry } from "../../src/contracts/tools/registry.js";
import { allowAllGate } from "./allow-all-gate.js";
import { fakeToolSession, fakeToolShell, toolEnv } from "./tool-session.js";
import { passingDryRun } from "./passing-dry-run.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { BrowserFleet } from "../../src/platform/browser/fleet.js";
import { BrowserWindows } from "../../src/adapters/tools/browser/browser-windows.js";
import { fakeFleetDeps } from "./fake-browser.js";
import { testApprovalsFileFor } from "./skill-approvals.js";

/** 테스트의 상대경로 해석 기준 — 프로덕션에서는 조립부가 세션 루트를 채운다. */
export const CANONICAL_WORKING_DIR = "/tmp";

/**
 * 런타임에 실제로 등록되는 도구 이름 (채널 조건부인 Telegram 메시지 도구 3개는 제외).
 *
 * 이 목록은 reachability 의 Test A 가 실제 조립 결과와 대조하므로 손으로 흘려 쓸 수 없다.
 * 도구를 추가·제거하면 Test A 가 먼저 red 가 되고, 그 다음 정책·설명문 검사가 새 목록 기준으로 다시 판정한다.
 */
export const KNOWN_TOOL_NAMES = [
  "bash",
  "web_fetch",
  "web_search",
  "glob",
  "grep",
  "read_file",
  "write_file",
  "edit_file",
  "delete_file",
  "move_file",
  "skill_view",
  "skill_status",
  "skill_create",
  "skill_update",
  "cron_create",
  "cron_update",
  "cron_delete",
  "cron_list",
  "project_distill",
  "system_jobs_history",
  "tool_output",
  "picture_view",
  "received_file",
  "user_profile_update",
  "project_list",
  "project_create",
  "project_delete",
  "browser_open",
  "browser_read",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_screenshot",
  "browser_responses",
  "browser_close",
  "send_file",
] as const;

export function createCanonicalToolRegistry(): ToolRegistry {
  // T-1526: 환경(프로세스에 하나인 의존)과 세션 핸들(키·작업 폴더·스킬 루트·셸)로 나뉜다 — 프로덕션 실행기와 같은 모양.
  return createToolRegistry(
    toolEnv({
      // web_search의 claude-native backend 가용성. 정규 조립(claudecode provider 활성)에는 항상 있다 —
      // 없으면 auto 체인이 비어 web_search 자체가 노출되지 않는데, 그건 정책 결함이 아니라 이 목의 결함이다.
      enabledProviders: claudecode(true),
      // 게이트는 bash 와 한 묶음이다(T-119) — 정규 조립(gateway)에는 항상 있다. 셸(커널)은 세션 핸들 쪽.
      permissionGate: allowAllGate(),
      // skill_view는 로더가 있어야 등록된다 — 정규 조립에는 항상 있다(gateway가 주입).
      // 쓰기 툴은 draftStore + 세션의 스킬 루트가 **둘 다** 있어야 등록된다. 정규 조립(gateway)에는
      // 둘 다 있으므로 여기서도 채운다 — 빠뜨리면 Test A가 "도구가 없다"로 red가 되는데
      // 그건 정책 결함이 아니라 이 목의 결함이다.
      skillLoader: { findEligibleSkill: async () => undefined } as never,
      draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
      // cron 도구는 owner가 직접 대화하는 세션에 등록된다 — gateway가 registrar를 주입하고
      // session-executor가 신뢰 좌표로 clamp한다. 정규 조립에는 항상 있다.
      cron: {
        registrar: { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const },
        // 사전 점검은 registrar 와 한 묶음(T-119) — 정규 조립에는 항상 있다.
        dryRun: passingDryRun(),
      },
      // `project_distill`도 같은 clamp(live-owner) — 정규 조립에는 항상 있다.
      projectDistill: { distill: async () => ({ status: "nothing" }) },
      // `system_jobs_history`도 같은 clamp(live-owner, T-174 D7) — 정규 조립에는 항상 있다(gateway가 이력 저장소를 주입).
      systemJobHistory: { read: () => [] },
      // `tool_output`은 모든 신뢰 등급에 열린다(T-1152) — 정규 조립에는 항상 있다(gateway가 기록 읽기를 주입).
      conversationRecords: async () => ({ entries: [], complete: true }),
      // `picture_view` 는 소유자 직접 대화에만(T-2231) — 정규 조립에는 항상 있다(gateway 가 사진 보관소를 주입).
      turnPictures: { read: async () => undefined },
      // `received_file` 도 같다(T-2409).
      receivedFiles: { find: async () => undefined, read: async () => undefined },
      // `user_profile_update`도 같은 clamp(live-owner) — 정규 조립에는 항상 있다(gateway가 저장소를 주입).
      userProfile: { store: { read: () => undefined, write: () => ({ ok: true }) } },
      // 프로젝트 도구 셋도 같은 clamp(live-owner, T-818) — 정규 조립에는 항상 있다(gateway가 서비스 셀을 주입).
      projectAdmin: { service: () => undefined },
      // 브라우저 도구 8개도 같은 clamp(live-owner, T-046) — 정규 조립에는 항상 있다(gateway가 fleet 을 주입).
      // Chrome 이 없는 기계에서도 도구는 등록되고 호출 때 "쓸 수 없다"로 답한다.
      browser: {
        fleet: new BrowserFleet(fakeFleetDeps().deps),
        windows: new BrowserWindows(),
        grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
        resolveHost: async () => [],
        // No screenshot is taken here; a path that cannot be created keeps a stray one out of the repo (T-1868).
        stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}`,
      },
      // `send_file` 은 제3자 축만 막는다(T-1863) — 정규 조립에는 항상 있다(gateway 가 채널·예약 첨부를 주입).
      files: { live: {}, scheduled: () => undefined, stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}` },
    }),
    fakeToolSession({
      key: normalizeStoreSessionKey("project:reachability:cli:main"),
      workingDir: CANONICAL_WORKING_DIR,
      workspaceRoot: "/tmp/sponge-reachability",
      skillsRoot: "/tmp/sponge-reachability/skills",
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      getChannelType: () => "cli",
      // 커널이 있는 세션 — bash 가 등록된다.
      shell: fakeToolShell(),
    }),
  );
}
