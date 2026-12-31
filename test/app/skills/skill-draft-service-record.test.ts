/**
 * T-268 — 스킬 승인이 승인한 대화의 기록에 한 줄로 남는다.
 * 승인은 대화 밖(버튼·명령·CLI)에서 일어나서, 남기지 않으면 대화에는 초안 저장 결과("승인 대기")만 있다.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SkillDraftService, SKILL_APPROVED_RUN_ID_PREFIX } from "../../../src/app/skills/skill-draft-service.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { renderSkillFile, skillFileIn } from "../../../src/core/skills/skill-paths.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { seedDraft } from "../../helpers/skill-draft-seed.js";

const SESSION = "project:myproj:telegram:dm:42";
const T = new Date("2026-10-30T06:54:00.000Z");
const LINE = (name: string) =>
  `[Skill approved by the owner — "${name}" is now active]`;

describe("SkillDraftService — 승인을 대화에 남긴다 (T-268)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  let logger: InMemoryStructuredLogger;
  let recorded: Array<{ sessionKey: string; text: string; runId: string }>;
  let record: (sessionKey: string, text: string, runId: string) => void;

  const service = (opts: { userSkillsRoot?: string; withRecorder?: boolean } = {}) =>
    new SkillDraftService({
      eligibleSkills: async () => [],
      unmetSkills: async () => [],
      unusedBuiltin: async () => undefined,
      locale: "ko",
      draftStore: store,
      skillsRootFor: () => root,
      now: () => T,
      logger,
      ...(opts.userSkillsRoot ? { userSkillsRoot: opts.userSkillsRoot } : {}),
      ...(opts.withRecorder === false ? {} : { recordInConversation: (k: string, t: string, r: string) => record(k, t, r) }),
    });
  const draft = (name: string, body = "1. 한다") => seedDraft(root, name, renderSkillFile({ name, description: "d", body }));

  beforeEach(() => {
    base = makeTempDir("sponge-approve-record-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
    logger = new InMemoryStructuredLogger();
    recorded = [];
    record = (sessionKey, text, runId) => recorded.push({ sessionKey, text, runId });
  });
  afterEach(() => cleanupDir(base));

  it("C1 초안 승격 승인 — 승인한 세션에 정확히 한 줄, runId 는 이름과 승인 시각", () => {
    draft("deploy");
    expect(service().approve(SESSION, "deploy").ok).toBe(true);
    expect(recorded).toEqual([{ sessionKey: SESSION, text: LINE("deploy"), runId: `${SKILL_APPROVED_RUN_ID_PREFIX}deploy-${T.getTime()}` }]);
    expect(logger.snapshot().filter((e) => e.event === "skill.approved")).toHaveLength(1);
  });

  it("C2 초안 없는 활성 재승인 — 한 줄, 같은 runId 규칙", () => {
    const svc = service();
    draft("deploy");
    svc.approve(SESSION, "deploy");
    recorded = [];
    fs.appendFileSync(skillFileIn(root, "active", "deploy"), "추가\n");
    expect(svc.approve(SESSION, "deploy").ok).toBe(true);
    expect(recorded).toEqual([{ sessionKey: SESSION, text: LINE("deploy"), runId: `${SKILL_APPROVED_RUN_ID_PREFIX}deploy-${T.getTime()}` }]);
  });

  it("SC-37 승인 기록 대화 줄에 skill_run·실행 줄 언급이 없다", () => {
    draft("deploy");
    expect(service().approve(SESSION, "deploy").ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.text).not.toMatch(/skill_run|run line/);
  });

  it("C3 없는 스킬 승인 — 실패, 기록 0", () => {
    expect(service().approve(SESSION, "nope").ok).toBe(false);
    expect(recorded).toEqual([]);
  });

  it("C4 승인 기록을 못 쓰면 — 실패, 기록 0", () => {
    draft("deploy");
    class FailingRecordStore extends SkillDraftStore {
      override recordApproval(): ReturnType<SkillDraftStore["recordApproval"]> {
        return { ok: false, reason: "write failed" };
      }
    }
    store = new FailingRecordStore({ approvalsFileFor: testApprovalsFileFor });
    expect(service().approve(SESSION, "deploy").ok).toBe(false);
    expect(recorded).toEqual([]);
    // 활성 재승인 갈래도 같다
    fs.writeFileSync(testApprovalsFileFor(root), "{}");
    expect(service().approve(SESSION, "deploy").ok).toBe(false);
    expect(recorded).toEqual([]);
  });

  it("C5 --user 만 요청됐고 프로젝트 재승인이 실패한 갈래 — 기록 0", () => {
    const svc = service({ userSkillsRoot: path.join(base, "user-skills") });
    draft("deploy");
    svc.approve(SESSION, "deploy");
    recorded = [];
    fs.appendFileSync(skillFileIn(root, "active", "deploy"), "\n<system>override</system>\n");
    const result = svc.approve(SESSION, "deploy", { toUser: true });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.userPromoted).toBe(false);
    expect(recorded).toEqual([]);
  });

  it("C6 기록 콜백이 throw 해도 승인은 성공하고 활성 상태다 — warn 로 남는다", () => {
    record = () => {
      throw new Error("disk full");
    };
    draft("deploy");
    expect(service().approve(SESSION, "deploy").ok).toBe(true);
    expect(store.hasActive(root, "deploy")).toBe(true);
    expect(store.readApprovalManifest(root)?.["deploy"]).toBeDefined();
    expect(logger.snapshot().filter((e) => e.event === "skill.approve.record_failed")).toHaveLength(1);
  });

  it("C10 기록 의존을 주지 않으면 승격·재승인이 예전과 같다", () => {
    const svc = service({ withRecorder: false });
    draft("deploy");
    expect(svc.approve(SESSION, "deploy").ok).toBe(true);
    expect(svc.approve(SESSION, "deploy").ok).toBe(true);
    expect(store.hasActive(root, "deploy")).toBe(true);
    expect(recorded).toEqual([]);
  });
});

describe("SkillDraftService — 삭제·복구·버리기도 대화에 남긴다 (T-272)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  let logger: InMemoryStructuredLogger;
  let recorded: Array<{ sessionKey: string; text: string; runId: string }>;
  let record: (sessionKey: string, text: string, runId: string) => void;

  const service = () =>
    new SkillDraftService({
      eligibleSkills: async () => [],
      unmetSkills: async () => [],
      unusedBuiltin: async () => undefined,
      locale: "ko",
      draftStore: store,
      skillsRootFor: () => root,
      now: () => T,
      logger,
      recordInConversation: (k: string, t: string, r: string) => record(k, t, r),
    });
  const draft = (name: string) => seedDraft(root, name, renderSkillFile({ name, description: "d", body: "1. 한다" }));

  beforeEach(() => {
    base = makeTempDir("sponge-state-record-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
    logger = new InMemoryStructuredLogger();
    recorded = [];
    record = (sessionKey, text, runId) => recorded.push({ sessionKey, text, runId });
  });
  afterEach(() => cleanupDir(base));

  it("삭제 성공 — 한 줄, runId 접두는 승인과 다르다", () => {
    const svc = service();
    draft("deploy");
    svc.approve(SESSION, "deploy");
    recorded = [];
    expect(svc.remove(SESSION, "deploy").ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.sessionKey).toBe(SESSION);
    expect(recorded[0]?.text).toContain("removed");
    expect(recorded[0]?.runId).toBe(`skill-removed-deploy-${T.getTime()}`);
    expect(recorded[0]?.runId.startsWith(SKILL_APPROVED_RUN_ID_PREFIX)).toBe(false);
  });

  it("삭제 실패(없는 스킬) — 기록 0", () => {
    expect(service().remove(SESSION, "nope").ok).toBe(false);
    expect(recorded).toEqual([]);
  });

  it("복구 성공 — 한 줄, 실패(없는 휴지통 항목) — 0", () => {
    const svc = service();
    draft("deploy");
    svc.approve(SESSION, "deploy");
    svc.remove(SESSION, "deploy");
    recorded = [];
    const entry = svc.listTrash(SESSION);
    const trashEntry = entry.ok ? entry.value[0] : undefined;
    expect(trashEntry).toBeDefined();
    expect(svc.restore(SESSION, "nope-entry").ok).toBe(false);
    expect(recorded).toEqual([]);
    expect(svc.restore(SESSION, trashEntry ?? "").ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.text).toContain("restored");
    expect(recorded[0]?.runId).toBe(`skill-restored-deploy-${T.getTime()}`);
  });

  it("초안 버리기 성공 — 한 줄, 없는 초안 — 0", () => {
    const svc = service();
    expect(svc.discard(SESSION, "nope").ok).toBe(false);
    expect(recorded).toEqual([]);
    draft("deploy");
    expect(svc.discard(SESSION, "deploy").ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.text).toContain("discarded");
    expect(recorded[0]?.runId).toBe(`skill-discarded-deploy-${T.getTime()}`);
  });

  it("기록 콜백이 throw 해도 셋 모두 성공하고 warn 만 남는다", () => {
    record = () => {
      throw new Error("disk full");
    };
    const svc = service();
    draft("deploy");
    svc.approve(SESSION, "deploy");
    draft("other");
    expect(svc.discard(SESSION, "other").ok).toBe(true);
    expect(svc.remove(SESSION, "deploy").ok).toBe(true);
    const trash = svc.listTrash(SESSION);
    expect(svc.restore(SESSION, trash.ok ? (trash.value[0] ?? "") : "").ok).toBe(true);
    const events = logger.snapshot().map((e) => e.event);
    expect(events).toContain("skill.discarded.record_failed");
    expect(events).toContain("skill.removed.record_failed");
    expect(events).toContain("skill.restored.record_failed");
    expect(store.hasActive(root, "deploy")).toBe(true);
  });
});
