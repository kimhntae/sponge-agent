/**
 * `readApprovalRecordFile`·`readSkillApprovalState` — 승인 기록 읽기와 상태 넷(T-1179 D1·D6).
 * 로더·`/skills list`·`skill_status` 가 같은 판정을 읽으므로, 같은 픽스처에서 셋의 결론이 맞는지도 여기서 대조한다.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { readApprovalRecord, readApprovalRecordFile, readSkillApprovalState } from "../../../src/platform/skills/approval-state.js";
import { newerApprovalManifestFormat } from "../../../src/contracts/skills/approval.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { SkillLoader } from "../../../src/platform/skills/loader.js";
import { SkillDraftService } from "../../../src/app/skills/skill-draft-service.js";
import { createSkillStatusTool } from "../../../src/adapters/tools/skills/skill-status-tool.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { skillDirIn } from "../../../src/core/skills/skill-paths.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../helpers/test-tool-registry.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { seedDraft } from "../../helpers/skill-draft-seed.js";

const newSkillStatusToolRegistry = (...args: Parameters<typeof createSkillStatusTool>) =>
  toolRegistryForTest([createSkillStatusTool(...args)]);

const SESSION = "project:stocks:cli";
const SKILL = "---\nname: collect\ndescription: d\n---\n\n본문\n";
const copy = MODEL_COPY.results.skillStatus;

let base: string;
let root: string;
let store: SkillDraftStore;

const read = () => readSkillApprovalState(store, root, "collect");
const writeActive = () => {
  const dir = skillDirIn(root, "active", "collect");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), SKILL);
};
const record = () => {
  const r = store.recordApproval(root, "collect", new Date("2026-11-09T00:00:00Z"));
  if (!r.ok) throw new Error(r.reason);
};

beforeEach(() => {
  base = makeTempDir("sponge-approval-state-");
  root = path.join(base, "skills");
  store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
});
afterEach(() => cleanupDir(base));

describe("readApprovalRecordFile", () => {
  it("기록 파일이 없으면 빈 기록 {} — 승인된 것이 없는 정상 상태", () => {
    expect(readApprovalRecordFile(testApprovalsFileFor(root))).toEqual({});
  });

  it("JSON 이 깨졌거나 스키마가 다르면 undefined — 빈 기록으로 바꾸지 않는다", () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(testApprovalsFileFor(root), "{ broken");
    expect(readApprovalRecordFile(testApprovalsFileFor(root))).toBeUndefined();
    fs.writeFileSync(testApprovalsFileFor(root), JSON.stringify({ x: { approvedAt: 5 } }));
    expect(readApprovalRecordFile(testApprovalsFileFor(root))).toBeUndefined();
  });

  it("없음이 아닌 읽기 오류(기록 자리가 디렉토리)는 던진다 — 호출자가 정한다", () => {
    fs.mkdirSync(testApprovalsFileFor(root), { recursive: true });
    expect(() => readApprovalRecordFile(testApprovalsFileFor(root))).toThrow();
  });
});

describe("readSkillApprovalState — 상태 넷 (T-1179 D6)", () => {
  it("SC-05 기록 있는 활성 → approved", () => {
    writeActive();
    record();
    expect(read()).toBe("approved");
  });

  it("SC-06 기록 없는 활성 → needs_approval (기록 파일 없음·깨짐 포함)", () => {
    writeActive();
    expect(read()).toBe("needs_approval");
    fs.writeFileSync(testApprovalsFileFor(root), "{ broken");
    expect(read()).toBe("needs_approval");
  });

  it("SC-07 초안만 → draft_pending", () => {
    seedDraft(root, "collect", SKILL);
    expect(read()).toBe("draft_pending");
  });

  it("SC-08 어느 것도 아님 → none (기록만 있고 폴더가 없어도)", () => {
    expect(read()).toBe("none");
    record();
    expect(read()).toBe("none");
  });
});

describe("같은 픽스처에서 로더·/skills list·skill_status 의 결론이 같다 (SC-05~08)", () => {
  async function conclusions() {
    const loader = new SkillLoader({
      approvalsFileFor: testApprovalsFileFor,
      bundledSkillsDir: path.join(base, "bundled"),
      userSkillsDir: path.join(base, "user"),
      projectSkillsDir: root,
    });
    const service = new SkillDraftService({ eligibleSkills: async () => [], unmetSkills: async () => [], unusedBuiltin: async () => undefined, locale: "ko", draftStore: store, skillsRootFor: () => root });
    const listed = service.list(SESSION);
    if (!listed.ok) throw new Error("list failed");
    const status = newSkillStatusToolRegistry({ skillLoader: loader, approvalStore: store, skillsRoot: root });
    return {
      loaded: (await loader.loadEligibleSkills()).some((s) => s.name === "collect"),
      needsApproval: listed.value.needsReapproval.includes("collect"),
      // An unknown skill throws since T-1255; its message is the sentence the model reads.
      status: await status.executeTool("skill_status", { name: "collect" }).catch((error: unknown) => (error as Error).message),
    };
  }
  const sentence = (t: string) => fillTemplate(t, { name: "collect" });

  it("SC-05 approved — 로드됨 · 목록 경고 없음 · approved 문장", async () => {
    writeActive();
    record();
    expect(await conclusions()).toEqual({ loaded: true, needsApproval: false, status: sentence(copy.approved) });
  });

  it("SC-06 needs_approval — 로드 안 됨 · 목록 경고 · needsApproval 문장", async () => {
    writeActive();
    expect(await conclusions()).toEqual({ loaded: false, needsApproval: true, status: sentence(copy.needsApproval) });
  });

  it("SC-07 draft_pending — 로드 안 됨 · 목록 경고 없음 · draftPending 문장", async () => {
    seedDraft(root, "collect", SKILL);
    expect(await conclusions()).toEqual({ loaded: false, needsApproval: false, status: sentence(copy.draftPending) });
  });

  it("SC-08 none — 로드 안 됨 · 목록 경고 없음 · Unknown skill", async () => {
    expect(await conclusions()).toEqual({ loaded: false, needsApproval: false, status: "Unknown skill: collect" });
  });
});

// ── T-1616: 더 새 sponge 가 쓴 승인 기록 ─────────────────────────────────────────────────────────────
// 판정은 newerApprovalManifestFormat 하나(스펙 skill-approval-record-newer.md "정한 것" 1). 픽스처는 스펙 "근거"의
// 판정 결과를 따른다 — 항목 안 모르는 칸만 newer, 나머지 스키마 불일치는 깨짐.

const ENTRY = { approvedAt: "2026-11-27T00:00:00.000Z" };
const NEWER = { collect: { ...ENTRY, futureField: 1 } };
const BROKEN_SHAPES: Record<string, unknown> = {
  "최상위 version": { version: 2, collect: ENTRY },
  "{version, skills} 감싸기": { version: 2, skills: { collect: ENTRY } },
  "모르는 칸 + 값 불일치": { collect: { ...ENTRY, approvedAt: 5, futureField: 1 } },
};
const writeRecord = (value: unknown) => {
  fs.mkdirSync(path.dirname(testApprovalsFileFor(root)), { recursive: true });
  fs.writeFileSync(testApprovalsFileFor(root), typeof value === "string" ? value : JSON.stringify(value));
};

describe("readApprovalRecord — 읽음 / 더 새 / 깨짐 (T-1616 D1)", () => {
  it("없음 → 빈 기록, 정상 → 그 기록", () => {
    expect(readApprovalRecord(testApprovalsFileFor(root))).toEqual({ kind: "read", manifest: {} });
    writeRecord({ collect: ENTRY });
    expect(readApprovalRecord(testApprovalsFileFor(root))).toEqual({ kind: "read", manifest: { collect: ENTRY } });
  });

  it("항목 안 모르는 칸 → newer, 투영(readApprovalRecordFile)은 지금처럼 undefined", () => {
    writeRecord(NEWER);
    expect(readApprovalRecord(testApprovalsFileFor(root))).toMatchObject({ kind: "newer", newer: { kind: "fields" } });
    expect(readApprovalRecordFile(testApprovalsFileFor(root))).toBeUndefined();
  });

  it.each([["깨진 JSON", "{ broken"] as [string, unknown], ...Object.entries(BROKEN_SHAPES)])("%s → broken", (_label, value) => {
    writeRecord(value);
    expect(readApprovalRecord(testApprovalsFileFor(root))).toEqual({ kind: "broken" });
    expect(readApprovalRecordFile(testApprovalsFileFor(root))).toBeUndefined();
  });

  it("C2 판정은 하나 — 기동 스캔의 판정과 newer 로 보는 집합이 같다", () => {
    const fixtures: unknown[] = [NEWER, { collect: ENTRY }, ...Object.values(BROKEN_SHAPES)];
    for (const value of fixtures) {
      writeRecord(value);
      const isNewer = readApprovalRecord(testApprovalsFileFor(root)).kind === "newer";
      expect(isNewer).toBe(newerApprovalManifestFormat(value) !== undefined);
    }
  });
});

describe("readSkillApprovalState — 더 새 기록 (T-1616 D2)", () => {
  it("활성 폴더 + 더 새 기록 → record_newer, 초안만 → draft_pending, 아무것도 없음 → none", () => {
    writeRecord(NEWER);
    expect(read()).toBe("none");
    seedDraft(root, "collect", SKILL);
    expect(read()).toBe("draft_pending");
    writeActive();
    expect(read()).toBe("record_newer");
  });

  it("C1 같은 픽스처 — 로드 안 됨 · 목록 꺼짐 + approvalRecordNewer · recordNewer 문장", async () => {
    writeActive();
    writeRecord(NEWER);
    const loader = new SkillLoader({
      approvalsFileFor: testApprovalsFileFor,
      bundledSkillsDir: path.join(base, "bundled"),
      userSkillsDir: path.join(base, "user"),
      projectSkillsDir: root,
    });
    const service = new SkillDraftService({ eligibleSkills: async () => [], unmetSkills: async () => [], unusedBuiltin: async () => undefined, locale: "ko", draftStore: store, skillsRootFor: () => root });
    const listed = service.list(SESSION);
    if (!listed.ok) throw new Error("list failed");
    const status = newSkillStatusToolRegistry({ skillLoader: loader, approvalStore: store, skillsRoot: root });
    const sentence = await status
      .executeTool("skill_status", { name: "collect" })
      .catch((error: unknown) => (error as Error).message);
    expect((await loader.loadEligibleSkills()).some((s) => s.name === "collect")).toBe(false);
    expect(listed.value.needsReapproval).toEqual(["collect"]);
    expect(listed.value.approvalRecordNewer).toBe(true);
    expect(sentence).toBe(fillTemplate(copy.recordNewer, { name: "collect" }));
    expect(sentence).not.toContain("/skills approve");
  });

  it("C4 다시 정상으로 바뀌면 다음 읽기부터 정상 — 상태를 캐시하지 않는다", () => {
    writeActive();
    writeRecord(NEWER);
    expect(read()).toBe("record_newer");
    writeRecord({ collect: ENTRY });
    expect(read()).toBe("approved");
  });
});

describe("readApprovalRecord — 판 표지 $version (T-1657)", () => {
  it("T-1657 RV-10 $version: 2 기록은 newer(판), 활성 폴더는 record_newer · $version: 1 은 정상 기록", () => {
    writeRecord({ $version: 2, collect: ENTRY });
    expect(readApprovalRecord(testApprovalsFileFor(root))).toEqual({
      kind: "newer",
      newer: { kind: "version", found: 2, known: 1 },
    });
    writeActive();
    expect(read()).toBe("record_newer");
    writeRecord({ $version: 1, collect: ENTRY });
    expect(readApprovalRecord(testApprovalsFileFor(root))).toEqual({ kind: "read", manifest: { collect: ENTRY } });
    expect(read()).toBe("approved");
  });

  it("T-1657 RV-13 $version: 1 + 항목 안 모르는 칸은 newer(fields)", () => {
    writeRecord({ $version: 1, collect: { ...ENTRY, extra: 1 } });
    expect(readApprovalRecord(testApprovalsFileFor(root))).toMatchObject({ kind: "newer", newer: { kind: "fields" } });
  });

  it("T-1657 RV-14 이상한 $version 은 broken", () => {
    for (const marker of [0, "2", 1.5, null, {}]) {
      writeRecord({ $version: marker, collect: ENTRY });
      expect(readApprovalRecord(testApprovalsFileFor(root))).toEqual({ kind: "broken" });
    }
  });
});
