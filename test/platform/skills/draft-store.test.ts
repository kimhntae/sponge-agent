import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { skillFileIn, skillDirIn, tierDirIn } from "../../../src/core/skills/skill-paths.js";
import { writeFileAtomic } from "../../../src/platform/fs/atomic.js";
import { realpathOrSelf } from "../../../src/platform/sandbox/normalize.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { newerApprovalManifestFormat } from "../../../src/contracts/skills/approval.js";
import { seedDraft } from "../../helpers/skill-draft-seed.js";

const FIXED = new Date("2026-08-10T12:00:00.000Z");
const STAMP = "2026-08-10T12-00-00-000Z";

describe("SkillDraftStore (AC-5)", () => {
  let root: string;
  let store: SkillDraftStore;

  beforeEach(() => {
    root = path.join(makeTempDir("sponge-draft-"), "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor, now: () => FIXED });
  });

  afterEach(() => {
    cleanupDir(path.dirname(root));
  });

  function seedActive(name: string, content = "활성본") {
    const dir = skillDirIn(root, "active", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), content);
  }

  const write = (name: string, content: string) =>
    store.writeDraft(name, realpathOrSelf(skillFileIn(root, "pending", name)), content);

  // ── 쓰기·조회 ──────────────────────────────────────────────────────────────

  it("초안을 pending 티어에 기록한다", async () => {
    expect((await write("deploy", "초안 내용")).ok).toBe(true);
    expect(fs.readFileSync(skillFileIn(root, "pending", "deploy"), "utf-8")).toBe("초안 내용");
    expect(store.listDrafts(root)).toEqual(["deploy"]);
    expect(store.listActive(root)).toEqual([]);
  });

  it("같은 이름 초안은 덮어쓴다 — 재작성은 정상 흐름", async () => {
    await write("deploy", "v1");
    await write("deploy", "v2");
    expect(store.readDraft(root, "deploy")).toBe("v2");
  });

  it("C12 초안을 다시 쓰면 둘째 내용이 남고 초안 폴더에 임시 파일이 없다 (T-1543)", async () => {
    expect((await write("deploy", "v1")).ok).toBe(true);
    expect((await write("deploy", "v2")).ok).toBe(true);
    expect(fs.readFileSync(skillFileIn(root, "pending", "deploy"), "utf-8")).toBe("v2");
    expect(fs.readdirSync(skillDirIn(root, "pending", "deploy")).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("잘못된 이름은 거부하고 파일을 만들지 않는다", async () => {
    const result = await write("../escape", "x");
    expect(result.ok).toBe(false);
    expect(fs.existsSync(tierDirIn(root, "pending"))).toBe(false);
  });

  // ── 판정한 경로에만 쓴다 (T-2437) ──────────────────────────────────────────

  describe("writeDraft 가 여는 길", () => {
    const LEAKS = /\.nofollow|\/proc\/self\/fd|\/\.vol\//;
    let file: string;
    let folder: string;
    let outside: string;

    beforeEach(() => {
      file = realpathOrSelf(skillFileIn(root, "pending", "deploy"));
      folder = path.dirname(file);
      outside = path.join(path.dirname(root), "outside");
      fs.mkdirSync(path.join(outside, "deploy"), { recursive: true });
      fs.writeFileSync(path.join(outside, "deploy/SKILL.md"), "바깥");
    });
    const names = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
    const temps = (): string[] => fs.readdirSync(folder).filter((name) => name.includes(".tmp-"));

    it.each<[string, () => string, () => string]>([
      ["바로 위 폴더", () => folder, () => path.join(outside, "deploy")],
      ["그 위 폴더", () => path.dirname(folder), () => outside],
    ])("PM-06 DS-1 %s 가 밖으로 가는 링크면 쓰지 않는다", async (_name, link, to) => {
      await write("deploy", "v1");
      fs.renameSync(link(), `${link()}-aside`);
      fs.symlinkSync(to(), link());
      const before = names(outside);
      const result = await store.writeDraft("deploy", file, "v2");
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(LEAKS);
      expect(names(outside)).toEqual(before);
      expect(fs.readFileSync(path.join(outside, "deploy/SKILL.md"), "utf-8")).toBe("바깥");
    });

    it.each([0o022, 0o002])("DS-2 새 폴더는 소유자만, 파일 권한은 writeFileAtomic 과 같다 (umask %o)", async (mask) => {
      const before = process.umask(mask);
      try {
        expect((await store.writeDraft("deploy", file, "v1")).ok).toBe(true);
        const beside = path.join(outside, "beside");
        writeFileAtomic(beside, "v1");
        expect(fs.statSync(file).mode).toBe(fs.statSync(beside).mode);
        for (const dir of [root, tierDirIn(root, "pending"), folder]) expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      } finally {
        process.umask(before);
      }
    });

    it("DS-3 있던 폴더의 권한은 그대로다", async () => {
      fs.mkdirSync(folder, { recursive: true });
      fs.chmodSync(folder, 0o755);
      expect((await store.writeDraft("deploy", file, "v1")).ok).toBe(true);
      expect(fs.statSync(folder).mode & 0o777).toBe(0o755);
    });

    it("DS-4 옛 초안은 제자리에서 덮이지 않고 교체된다", async () => {
      await store.writeDraft("deploy", file, "v1");
      const kept = path.join(outside, "kept");
      fs.linkSync(file, kept);
      expect((await store.writeDraft("deploy", file, "v2")).ok).toBe(true);
      expect([file, kept].map((each) => fs.readFileSync(each, "utf-8"))).toEqual(["v2", "v1"]);
      expect(temps()).toEqual([]);
    });

    it("DS-5 초안 자리가 폴더면 실패하고 임시 파일을 남기지 않는다", async () => {
      fs.mkdirSync(file, { recursive: true });
      fs.writeFileSync(path.join(file, "x"), "x");
      expect((await store.writeDraft("deploy", file, "v1")).ok).toBe(false);
      expect(fs.readFileSync(path.join(file, "x"), "utf-8")).toBe("x");
      expect(temps()).toEqual([]);
    });

    it("DS-5 같은 대상의 오래된 임시 파일을 치운다", async () => {
      fs.mkdirSync(folder, { recursive: true });
      const stale = `${file}.tmp-1-1-deadbeef`;
      fs.writeFileSync(stale, "half");
      const old = new Date(Date.now() - 2 * 3_600_000);
      fs.utimesSync(stale, old, old);
      expect((await store.writeDraft("deploy", file, "v1")).ok).toBe(true);
      expect(fs.readdirSync(folder)).toEqual(["SKILL.md"]);
    });

    it.each(["../escape", "a/b", "..", ""])("DS-6 이름이 %j 면 멀쩡한 경로에도 쓰지 않는다", async (name) => {
      expect((await store.writeDraft(name, file, "x")).ok).toBe(false);
      expect(fs.existsSync(folder)).toBe(false);
    });
  });

  it("없는 초안 읽기는 undefined", () => {
    expect(store.readDraft(root, "nope")).toBeUndefined();
  });

  it("초안 파일을 읽을 수 없으면(없음이 아닌 오류) undefined로 바꾸지 않고 던진다", () => {
    // 초안 파일 자리에 폴더가 있다 — 읽기가 ENOENT가 아닌 오류(EISDIR)로 실패한다.
    fs.mkdirSync(skillFileIn(root, "pending", "blocked"), { recursive: true });
    expect(() => store.readDraft(root, "blocked")).toThrow();
  });

  // ── promote ────────────────────────────────────────────────────────────────

  it("초안만 있으면 활성으로 옮기고 pending을 비운다", () => {
    seedDraft(root, "deploy", "내용");
    expect(store.promote(root, "deploy").ok).toBe(true);

    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("내용");
    expect(store.listDrafts(root)).toEqual([]);
    expect(store.listActive(root)).toEqual(["deploy"]);
  });

  it("기존 활성본이 있으면 trash로 백업하고 교체한다", () => {
    seedActive("deploy", "구버전");
    seedDraft(root, "deploy", "신버전");

    expect(store.promote(root, "deploy").ok).toBe(true);
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("신버전");
    expect(
      fs.readFileSync(skillFileIn(root, "trash", `deploy-${STAMP}`), "utf-8"),
    ).toBe("구버전");
  });

  it("초안이 없으면 실패하고 파일시스템을 건드리지 않는다", () => {
    seedActive("deploy", "그대로");
    const result = store.promote(root, "deploy");
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("그대로");
  });

  /**
   * pending 자리에 파일이 있으면 rename이 **성공**해버려 활성 티어에 스킬 아닌 항목이
   * 남는다 — 로더는 디렉토리만 보므로 겉보기엔 조용히 사라진 것처럼 보인다.
   * 백업보다 먼저 검사해 기존 활성본을 건드리지 않고 거부해야 한다.
   */
  it("pending이 디렉토리가 아니면 거부하고 활성본을 건드리지 않는다", () => {
    seedActive("deploy", "원본");
    fs.mkdirSync(tierDirIn(root, "pending"), { recursive: true });
    fs.writeFileSync(skillDirIn(root, "pending", "deploy"), "not a directory");

    expect(store.promote(root, "deploy").ok).toBe(false);
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("원본");
    expect(store.listActive(root)).toEqual(["deploy"]);
  });

  /**
   * 원자성 (요구사항 NFR) — 2단계 rename이 실패하면 백업을 되돌린다.
   * 어느 중간 상태에서도 활성 티어에는 0개 또는 1개만 존재해야 한다.
   */
  it("2단계 실패 시 백업을 되돌린다", () => {
    seedActive("deploy", "원본");
    seedDraft(root, "deploy", "신버전");

    // 첫 rename(백업)은 통과시키고 두 번째(승격)만 실패시킨다.
    let calls = 0;
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      calls += 1;
      if (calls === 2) throw new Error("injected rename failure");
      return real(from, to);
    });

    try {
      const result = store.promote(root, "deploy");
      expect(result.ok).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // 복구됨 — 활성본이 원래대로 하나 존재한다.
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("원본");
    expect(store.listActive(root)).toEqual(["deploy"]);
    // 초안은 그대로 남아 재시도할 수 있다.
    expect(store.listDrafts(root)).toEqual(["deploy"]);
  });

  // ── promote — 기존 스킬 갱신은 SKILL.md 만 바꾼다 (T-281) ─────────────────────

  describe("promote — 활성본이 있으면 SKILL.md 만 바꾼다 (T-281)", () => {
    const activeDir = () => skillDirIn(root, "active", "deploy");
    function seedWithFiles() {
      seedActive("deploy", "원본");
      fs.mkdirSync(path.join(activeDir(), "scripts"), { recursive: true });
      fs.mkdirSync(path.join(activeDir(), "references"), { recursive: true });
      fs.writeFileSync(path.join(activeDir(), "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
      fs.writeFileSync(path.join(activeDir(), "references", "a.md"), "참고");
    }
    const read = (...parts: string[]) => fs.readFileSync(path.join(activeDir(), ...parts), "utf-8");
    const trashEntries = () => store.listTrash(root);
    const trashFiles = (entry: string) => fs.readdirSync(skillDirIn(root, "trash", entry)).sort();

    it("P1 딸린 파일은 그대로 두고 SKILL.md 만 초안 것으로 바꾼다", () => {
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");

      const result = store.promote(root, "deploy");

      expect(result).toEqual({ ok: true, value: {} });
      expect(read("SKILL.md")).toBe("신버전");
      expect(read("scripts", "run.sh")).toBe("#!/bin/sh\necho hi\n");
      expect(read("references", "a.md")).toBe("참고");
      expect(store.hasDraft(root, "deploy")).toBe(false);
      expect(fs.existsSync(skillDirIn(root, "pending", "deploy"))).toBe(false);
    });

    it("P2 백업은 이전 SKILL.md 하나만 든 휴지통 폴더다", () => {
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");
      store.promote(root, "deploy");

      expect(trashEntries()).toEqual([`deploy-${STAMP}`]);
      expect(trashFiles(`deploy-${STAMP}`)).toEqual(["SKILL.md"]);
      expect(fs.readFileSync(skillFileIn(root, "trash", `deploy-${STAMP}`), "utf-8")).toBe("원본");
    });

    it("P3 갱신 백업 항목을 restore 가 되살린다", () => {
      let tick = 0;
      const ticking = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor, now: () => new Date(FIXED.getTime() + 1000 * tick++) });
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");
      expect(ticking.promote(root, "deploy").ok).toBe(true);
      const [backup] = ticking.listTrash(root);
      expect(ticking.moveToTrash(root, "deploy").ok).toBe(true);

      const restored = ticking.restoreFromTrash(root, backup!);

      expect(restored.ok).toBe(true);
      expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("원본");
    });

    it("P4 초안 폴더의 다른 파일은 옮기지 않고 초안 폴더째 지운다", () => {
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");
      fs.writeFileSync(path.join(skillDirIn(root, "pending", "deploy"), "extra.txt"), "x");

      expect(store.promote(root, "deploy").ok).toBe(true);

      expect(fs.existsSync(path.join(activeDir(), "extra.txt"))).toBe(false);
      expect(fs.existsSync(skillDirIn(root, "pending", "deploy"))).toBe(false);
    });

    it("P5 교체(두 번째 rename)가 실패하면 원본으로 되돌리고 빈 휴지통 항목을 남기지 않는다", () => {
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");
      let calls = 0;
      const real = fs.renameSync;
      const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        calls += 1;
        if (calls === 2) throw new Error("injected rename failure");
        return real(from, to);
      });
      try {
        expect(store.promote(root, "deploy").ok).toBe(false);
      } finally {
        spy.mockRestore();
      }

      expect(read("SKILL.md")).toBe("원본");
      expect(read("scripts", "run.sh")).toBe("#!/bin/sh\necho hi\n");
      expect(store.listDrafts(root)).toEqual(["deploy"]);
      expect(store.readDraft(root, "deploy")).toBe("신버전");
      expect(trashEntries()).toEqual([]);
    });

    it("P6 백업(첫 rename)이 실패하면 아무것도 바뀌지 않는다", () => {
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");
      const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
        throw new Error("injected backup failure");
      });
      try {
        expect(store.promote(root, "deploy").ok).toBe(false);
      } finally {
        spy.mockRestore();
      }

      expect(read("SKILL.md")).toBe("원본");
      expect(read("scripts", "run.sh")).toBe("#!/bin/sh\necho hi\n");
      expect(store.readDraft(root, "deploy")).toBe("신버전");
      expect(trashEntries()).toEqual([]);
    });

    it("P7 초안 폴더 삭제가 실패해도 승인은 성공이고 남은 경로를 돌려준다 · P7b 그 폴더는 초안 목록에 없다", () => {
      seedWithFiles();
      seedDraft(root, "deploy", "신버전");
      const spy = vi.spyOn(fs, "rmSync").mockImplementation(() => {
        throw new Error("injected rm failure");
      });
      let result: ReturnType<SkillDraftStore["promote"]>;
      try {
        result = store.promote(root, "deploy");
      } finally {
        spy.mockRestore();
      }

      expect(result).toEqual({ ok: true, value: { leftoverDraftDir: skillDirIn(root, "pending", "deploy") } });
      expect(read("SKILL.md")).toBe("신버전");
      expect(store.hasDraft(root, "deploy")).toBe(false);
      expect(store.listDrafts(root)).toEqual([]);
    });

    it("P8 새 스킬은 초안 폴더째 활성으로 옮긴다", () => {
      seedDraft(root, "new", "새것");
      fs.writeFileSync(path.join(skillDirIn(root, "pending", "new"), "extra.txt"), "x");

      expect(store.promote(root, "new")).toEqual({ ok: true, value: {} });

      expect(fs.readFileSync(skillFileIn(root, "active", "new"), "utf-8")).toBe("새것");
      expect(fs.existsSync(path.join(skillDirIn(root, "active", "new"), "extra.txt"))).toBe(true);
      expect(trashEntries()).toEqual([]);
      expect(fs.existsSync(skillDirIn(root, "pending", "new"))).toBe(false);
    });

    it("P9 활성 폴더에 SKILL.md 가 없으면 백업 없이 SKILL.md 를 넣고 딸린 파일은 둔다", () => {
      fs.mkdirSync(path.join(activeDir(), "scripts"), { recursive: true });
      fs.writeFileSync(path.join(activeDir(), "scripts", "run.sh"), "echo");
      seedDraft(root, "deploy", "신버전");

      expect(store.promote(root, "deploy").ok).toBe(true);

      expect(read("SKILL.md")).toBe("신버전");
      expect(read("scripts", "run.sh")).toBe("echo");
      expect(trashEntries()).toEqual([]);
    });
  });

  // ── 삭제 ───────────────────────────────────────────────────────────────────

  it("moveToTrash는 활성본을 trash로 옮긴다 (복구 가능)", () => {
    seedActive("deploy", "지울 것");
    expect(store.moveToTrash(root, "deploy").ok).toBe(true);
    expect(store.listActive(root)).toEqual([]);
    expect(fs.readFileSync(skillFileIn(root, "trash", `deploy-${STAMP}`), "utf-8")).toBe("지울 것");
  });

  it("없는 활성 스킬 삭제는 실패", () => {
    expect(store.moveToTrash(root, "nope").ok).toBe(false);
  });

  it("discardDraft는 초안만 지우고 활성본은 남긴다", () => {
    seedActive("deploy", "활성 유지");
    seedDraft(root, "deploy", "버릴 초안");
    expect(store.discardDraft(root, "deploy").ok).toBe(true);
    expect(store.listDrafts(root)).toEqual([]);
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("활성 유지");
  });

  /** 목록은 점 접두 항목을 걸러 티어 디렉토리 자신이 스킬로 보이지 않게 한다. */
  it("활성 목록에 티어 디렉토리가 섞이지 않는다", () => {
    seedActive("deploy");
    seedDraft(root, "draft-one", "x");
    expect(store.listActive(root)).toEqual(["deploy"]);
  });

  // ── 복구 (restoreFromTrash) ──────────────────────────────────────────────────

  it("trash → active로 복구한다", () => {
    seedActive("deploy", "복구될 내용");
    store.moveToTrash(root, "deploy");
    expect(store.listActive(root)).toEqual([]);

    const result = store.restoreFromTrash(root, `deploy-${STAMP}`);
    expect(result).toEqual({ ok: true, value: { skillName: "deploy" } });
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("복구될 내용");
    expect(store.listTrash(root)).toEqual([]);
  });

  it("active에 동명 스킬이 이미 있으면 복구를 거부한다 (침묵 덮어쓰기 금지)", () => {
    seedActive("deploy", "원본");
    store.moveToTrash(root, "deploy");
    seedActive("deploy", "새로 만든 것"); // 삭제 이후 같은 이름으로 재생성됨

    const result = store.restoreFromTrash(root, `deploy-${STAMP}`);
    expect(result.ok).toBe(false);
    // 양쪽 다 보존돼야 한다 — 새 활성본도, trash도.
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("새로 만든 것");
    expect(store.listTrash(root)).toEqual([`deploy-${STAMP}`]);
  });

  it("잘못된 trash 엔트리 이름은 거부한다", () => {
    expect(store.restoreFromTrash(root, "not-a-valid-entry").ok).toBe(false);
  });

  it("존재하지 않는 trash 엔트리는 거부한다", () => {
    expect(store.restoreFromTrash(root, `ghost-${STAMP}`).ok).toBe(false);
  });

  it("listTrash는 엔트리 이름을 그대로 나열한다 (원본명 아님 — 여러 세대 구분 필요)", () => {
    seedActive("deploy");
    store.moveToTrash(root, "deploy");
    expect(store.listTrash(root)).toEqual([`deploy-${STAMP}`]);
  });

  // ── TTL 스윕 (sweepExpiredDrafts) ────────────────────────────────────────────

  describe("sweepExpiredDrafts", () => {
    const TTL = 7 * 24 * 60 * 60 * 1000;

    it("TTL보다 오래된 초안을 제거하고 이름을 반환한다", () => {
      seedDraft(root, "stale", "오래된 초안");
      fs.utimesSync(skillFileIn(root, "pending", "stale"), FIXED, FIXED);
      const eightDaysLater = FIXED.getTime() + 8 * 24 * 60 * 60 * 1000;

      const swept = store.sweepExpiredDrafts(root, TTL, eightDaysLater);

      expect(swept).toEqual(["stale"]);
      expect(store.listDrafts(root)).toEqual([]);
    });

    it("TTL 이내 초안은 건드리지 않는다", () => {
      seedDraft(root, "fresh", "최근 초안");
      fs.utimesSync(skillFileIn(root, "pending", "fresh"), FIXED, FIXED);
      const sixDaysLater = FIXED.getTime() + 6 * 24 * 60 * 60 * 1000;

      const swept = store.sweepExpiredDrafts(root, TTL, sixDaysLater);

      expect(swept).toEqual([]);
      expect(store.listDrafts(root)).toEqual(["fresh"]);
    });

    it("여러 초안 중 만료분만 골라 제거한다", () => {
      // writeDraft는 실제 OS 시각으로 mtime을 찍는다(주입된 시계와 무관) — 두 초안의
      // mtime을 각각 명시적으로 고정해야 "오래됨/최근"이 결정적이다.
      seedDraft(root, "old", "오래됨");
      fs.utimesSync(skillFileIn(root, "pending", "old"), FIXED, FIXED);
      seedDraft(root, "new", "최근");
      const eightDaysLater = FIXED.getTime() + 8 * 24 * 60 * 60 * 1000;
      fs.utimesSync(skillFileIn(root, "pending", "new"), new Date(eightDaysLater), new Date(eightDaysLater));

      const swept = store.sweepExpiredDrafts(root, TTL, eightDaysLater);

      expect(swept).toEqual(["old"]);
      expect(store.listDrafts(root)).toEqual(["new"]);
    });

    it("활성 스킬은 건드리지 않는다 — pending만 대상", () => {
      seedActive("stable", "활성 스킬 — TTL 무관");
      const eightDaysLater = FIXED.getTime() + 8 * 24 * 60 * 60 * 1000;
      expect(store.sweepExpiredDrafts(root, TTL, eightDaysLater)).toEqual([]);
      expect(store.listActive(root)).toEqual(["stable"]);
    });
  });

  // ── user 티어 승격 (promoteToUser) ───────────────────────────────────────────

  describe("promoteToUser", () => {
    let userRoot: string;

    beforeEach(() => {
      userRoot = path.join(path.dirname(root), "user-skills");
    });

    it("active 스킬을 user 디렉토리로 복사한다", () => {
      seedActive("deploy", "승격될 내용");
      const result = store.promoteToUser(root, userRoot, "deploy");
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(path.join(userRoot, "deploy", "SKILL.md"), "utf-8")).toBe("승격될 내용");
    });

    it("복사다 — 원본(project active)은 그대로 남는다", () => {
      seedActive("deploy", "원본 유지");
      store.promoteToUser(root, userRoot, "deploy");
      expect(fs.readFileSync(skillFileIn(root, "active", "deploy"), "utf-8")).toBe("원본 유지");
      expect(store.listActive(root)).toEqual(["deploy"]);
    });

    it("user 티어에 동명 스킬이 이미 있으면 거부한다 (침묵 덮어쓰기 금지)", () => {
      seedActive("deploy", "이 프로젝트 버전");
      fs.mkdirSync(path.join(userRoot, "deploy"), { recursive: true });
      fs.writeFileSync(path.join(userRoot, "deploy", "SKILL.md"), "다른 프로젝트가 이미 승격한 버전");

      const result = store.promoteToUser(root, userRoot, "deploy");

      expect(result.ok).toBe(false);
      expect(fs.readFileSync(path.join(userRoot, "deploy", "SKILL.md"), "utf-8")).toBe(
        "다른 프로젝트가 이미 승격한 버전",
      );
    });

    it("C13 동명 사용자 스킬이 있으면 변경 전과 같은 문구로 거부하고 임시 파일을 남기지 않는다 (T-1543)", () => {
      seedActive("deploy", "이 프로젝트 버전");
      fs.mkdirSync(path.join(userRoot, "deploy"), { recursive: true });
      fs.writeFileSync(path.join(userRoot, "deploy", "SKILL.md"), "처음 값");

      const result = store.promoteToUser(root, userRoot, "deploy");

      expect(result).toEqual({ ok: false, reason: "user skill already exists: deploy (remove it first, or rename)" });
      expect(fs.readFileSync(path.join(userRoot, "deploy", "SKILL.md"), "utf-8")).toBe("처음 값");
      expect(fs.readdirSync(path.join(userRoot, "deploy")).filter((f) => f.includes(".tmp-"))).toEqual([]);
    });

    it("project active에 스킬이 없으면 거부한다", () => {
      expect(store.promoteToUser(root, userRoot, "ghost").ok).toBe(false);
    });
  });
});

describe("SkillDraftStore — 승인 기록 쓰기·지우기 (T-1179 D1·D2)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  const manifestPath = () => testApprovalsFileFor(root);
  const readManifest = (): Record<string, unknown> => JSON.parse(fs.readFileSync(manifestPath(), "utf-8"));

  beforeEach(() => {
    base = makeTempDir("sponge-approval-record-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
  });
  afterEach(() => cleanupDir(base));

  it("SC-12 recordApproval 은 .approved-content/ 를 새로 만들지 않고, 미리 있던 사본 파일은 남긴다", () => {
    expect(store.recordApproval(root, "a", FIXED).ok).toBe(true);
    expect(fs.existsSync(path.join(root, ".approved-content"))).toBe(false);
    const old = path.join(root, ".approved-content", "b.json");
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, "{}");
    expect(store.recordApproval(root, "b", FIXED).ok).toBe(true);
    expect(fs.readFileSync(old, "utf-8")).toBe("{}");
    expect(fs.readdirSync(path.join(root, ".approved-content"))).toEqual(["b.json"]);
  });

  it("SC-38 recordApproval 이 쓴 항목은 approvedAt 뿐 (T-1731)", () => {
    expect(store.recordApproval(root, "a", FIXED).ok).toBe(true);
    expect(Object.keys(readManifest()["a"] as object).sort()).toEqual(["approvedAt"]);
  });

  it("SC-13 항목 둘(a·b)에서 a 를 지우면 b 는 그대로, a 는 없다", () => {
    store.recordApproval(root, "a", FIXED);
    store.recordApproval(root, "b", FIXED);
    const before = readManifest()["b"];
    expect(store.removeApproval(root, "a")).toEqual({ ok: true, value: undefined });
    const after = readManifest();
    expect(after).not.toHaveProperty("a");
    expect(after["b"]).toEqual(before);
  });

  it("SC-14 없는 항목 지우기는 성공 무동작 — 기록 파일 바이트 불변, 기록 파일이 없으면 만들지 않는다", () => {
    expect(store.removeApproval(root, "a")).toEqual({ ok: true, value: undefined });
    expect(fs.existsSync(manifestPath())).toBe(false);
    store.recordApproval(root, "b", FIXED);
    const bytes = fs.readFileSync(manifestPath(), "utf-8");
    expect(store.removeApproval(root, "a")).toEqual({ ok: true, value: undefined });
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(bytes);
  });

  it("SC-15 깨진 기록 파일에는 쓰기·지우기 모두 오류를 돌려주고 덮어쓰지 않는다 (fail-closed)", () => {
    fs.mkdirSync(root, { recursive: true });
    for (const broken of ["{ broken", JSON.stringify({ a: { approvedAt: 5 } })]) {
      fs.writeFileSync(manifestPath(), broken);
      const recorded = store.recordApproval(root, "c", FIXED);
      expect(recorded.ok).toBe(false);
      const removed = store.removeApproval(root, "a");
      expect(removed.ok).toBe(false);
      expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(broken);
    }
  });

  it("잘못된 이름은 쓰기·지우기 모두 거부한다", () => {
    expect(store.recordApproval(root, "../x", FIXED).ok).toBe(false);
    expect(store.removeApproval(root, "../x").ok).toBe(false);
    expect(fs.existsSync(manifestPath())).toBe(false);
  });
});

describe("SkillDraftStore — 승인 기록은 주입된 자리에만 쓴다 (T-1559)", () => {
  let base: string;
  let root: string;
  let recordFile: string;
  beforeEach(() => {
    base = makeTempDir("sponge-approval-place-");
    root = path.join(base, "home", "skills");
    recordFile = path.join(base, "state", "skill-approvals.json");
  });
  afterEach(() => cleanupDir(base));
  const legacy = () => path.join(root, ".approved.json");

  it("SA-4 승인·해제가 주입된 자리(상태 폴더가 아직 없어도)에 쓰이고, 스킬 폴더 안 옛 자리는 끝까지 생기지 않는다", () => {
    const store = new SkillDraftStore({ approvalsFileFor: (dir) => (dir === root ? recordFile : undefined) });
    expect(store.recordApproval(root, "a", FIXED).ok).toBe(true);
    expect(Object.keys(JSON.parse(fs.readFileSync(recordFile, "utf-8")) as object)).toEqual(["a"]);
    expect(fs.existsSync(legacy())).toBe(false);
    expect(store.removeApproval(root, "a").ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(recordFile, "utf-8"))).toEqual({});
    expect(fs.existsSync(legacy())).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("SA-5 새 자리의 깨진 기록은 덮지 않고 실패한다", () => {
    const store = new SkillDraftStore({ approvalsFileFor: () => recordFile });
    fs.mkdirSync(path.dirname(recordFile), { recursive: true });
    fs.writeFileSync(recordFile, "{ broken");
    expect(store.recordApproval(root, "a", FIXED).ok).toBe(false);
    expect(fs.readFileSync(recordFile, "utf-8")).toBe("{ broken");
  });

  it("SA-5b 자리를 모르는 스킬 폴더(locator 가 undefined)는 쓰기·지우기가 실패를 돌려주고 파일을 만들지 않는다", () => {
    const store = new SkillDraftStore({ approvalsFileFor: () => undefined });
    const recorded = store.recordApproval(root, "a", FIXED);
    expect(recorded.ok).toBe(false);
    if (!recorded.ok) expect(recorded.reason).toContain("no approval record place");
    expect(store.removeApproval(root, "a").ok).toBe(false);
    expect(store.readApprovalManifest(root)).toBeUndefined();
    expect(fs.readdirSync(base)).toEqual([]);
  });

  it("SA-6b 스킬 폴더 안 옛 자리의 기록은 읽지 않는다 — 새 자리가 없으면 빈 기록이다", () => {
    const store = new SkillDraftStore({ approvalsFileFor: () => recordFile });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(legacy(), JSON.stringify({ a: { approvedAt: "2026-11-09T00:00:00.000Z" } }));
    expect(store.readApprovalManifest(root)).toEqual({});
  });
});

describe("SkillDraftStore.checkApprovalRecordWritable — 기록을 쓸 수 있는가 (T-1656 D1)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  const manifestPath = () => testApprovalsFileFor(root);
  const CORRUPTED = "approval manifest is corrupted — inspect it by hand, or delete it and approve again";

  beforeEach(() => {
    base = makeTempDir("sponge-approval-writable-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
  });
  afterEach(() => cleanupDir(base));

  /** 정상 기록에 항목 안 모르는 칸을 더한 것 — 더 새 빌드가 쓴 기록(스펙 근거: 항목 안 모르는 칸 → newer). */
  function writeNewer(): string {
    expect(store.recordApproval(root, "a", FIXED).ok).toBe(true);
    const record = JSON.parse(fs.readFileSync(manifestPath(), "utf-8")) as Record<string, Record<string, unknown>>;
    record["a"] = { ...record["a"], futureField: 1 };
    const raw = JSON.stringify(record);
    fs.writeFileSync(manifestPath(), raw);
    expect(newerApprovalManifestFormat(JSON.parse(raw))).toBeDefined();
    return raw;
  }

  it("S1 기록 파일이 없으면 통과하고 아무것도 쓰지 않는다", () => {
    expect(store.checkApprovalRecordWritable(root)).toEqual({ ok: true, value: undefined });
    expect(fs.existsSync(manifestPath())).toBe(false);
  });

  it("S2 정상 기록이면 통과하고 바이트 불변", () => {
    store.recordApproval(root, "a", FIXED);
    const bytes = fs.readFileSync(manifestPath(), "utf-8");
    expect(store.checkApprovalRecordWritable(root).ok).toBe(true);
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(bytes);
  });

  it("S3 깨진 기록은 지금과 같은 문장으로 거절하고 바이트 불변", () => {
    fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
    fs.writeFileSync(manifestPath(), "{ not json");
    expect(store.checkApprovalRecordWritable(root)).toEqual({ ok: false, reason: CORRUPTED });
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe("{ not json");
  });

  // T-1616: 더 새 판은 "손상" 문장이 아니라 제 사유(cause)로 거절한다 — 스펙 skill-approval-record-newer.md "정한 것" 1.
  it("S4 더 새 판 기록은 approval_record_newer 로 거절하고 바이트 불변", () => {
    const raw = writeNewer();
    const result = store.checkApprovalRecordWritable(root);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.cause).toBe("approval_record_newer");
      expect(result.reason).not.toBe(CORRUPTED);
    }
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(raw);
  });

  it("T-1616 더 새 판 기록에 recordApproval·removeApproval 도 approval_record_newer 로 거절하고 바이트 불변", () => {
    const raw = writeNewer();
    for (const result of [store.recordApproval(root, "b", FIXED), store.removeApproval(root, "a")]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.cause).toBe("approval_record_newer");
    }
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(raw);
    expect(store.readApprovalRecord(root).kind).toBe("newer");
  });

  it("T-1616 깨진 기록의 거절에는 cause 가 없다 — 지금 문장 그대로", () => {
    fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
    fs.writeFileSync(manifestPath(), "{ broken");
    expect(store.checkApprovalRecordWritable(root)).toEqual({ ok: false, reason: CORRUPTED });
  });

  it("S5 자리를 모르는 스킬 폴더는 'no approval record place' 로 거절한다", () => {
    const unlocated = new SkillDraftStore({ approvalsFileFor: () => undefined });
    const result = unlocated.checkApprovalRecordWritable(root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("no approval record place");
    expect(fs.readdirSync(base)).toEqual([]);
  });

  it("S6 같은 입력에서 확인·recordApproval·removeApproval 의 판정과 문장이 같다", () => {
    const verdicts = (s: SkillDraftStore) => {
      const check = s.checkApprovalRecordWritable(root);
      const before = fs.existsSync(manifestPath()) ? fs.readFileSync(manifestPath(), "utf-8") : undefined;
      const removed = s.removeApproval(root, "zz");
      const recorded = s.recordApproval(root, "zz", FIXED);
      // 판정만 비교한다 — 성공한 쓰기는 다음 입력 전에 되돌린다.
      if (before === undefined) fs.rmSync(manifestPath(), { force: true });
      else fs.writeFileSync(manifestPath(), before);
      const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
      return [reason(check), reason(removed), reason(recorded)];
    };
    const same = (v: (string | undefined)[]) => expect(new Set(v).size).toBe(1);
    same(verdicts(store)); // 파일 없음
    store.recordApproval(root, "a", FIXED);
    same(verdicts(store)); // 정상
    fs.writeFileSync(manifestPath(), "{ not json");
    same(verdicts(store)); // 깨짐
    fs.rmSync(manifestPath());
    writeNewer();
    same(verdicts(store)); // 더 새 판
    same(verdicts(new SkillDraftStore({ approvalsFileFor: () => undefined }))); // 자리 없음
  });
});

describe("SkillDraftStore — 판 표지 $version 은 읽기만 (T-1657)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  const manifestPath = () => testApprovalsFileFor(root);
  const entry = { approvedAt: "2026-11-27T00:00:00.000Z" };
  const writeRaw = (value: unknown): string => {
    const raw = JSON.stringify(value);
    fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
    fs.writeFileSync(manifestPath(), raw);
    return raw;
  };
  const keys = (): string[] => Object.keys(JSON.parse(fs.readFileSync(manifestPath(), "utf-8"))).sort();

  beforeEach(() => {
    base = makeTempDir("sponge-approval-version-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
  });
  afterEach(() => cleanupDir(base));

  it("T-1657 RV-7 $version: 1 기록에 승인을 쓰면 파일에 $version 이 남지 않고, 없던 기록에 쓴 파일에도 없다", () => {
    writeRaw({ $version: 1, a: entry });
    expect(store.recordApproval(root, "b", FIXED).ok).toBe(true);
    expect(keys()).toEqual(["a", "b"]);
    expect(Object.keys(store.readApprovalManifest(root) ?? {}).sort()).toEqual(["a", "b"]);
    fs.rmSync(manifestPath());
    expect(store.recordApproval(root, "c", FIXED).ok).toBe(true);
    expect(keys()).toEqual(["c"]);
  });

  it("T-1657 RV-8 $version: 1 기록에서 지워도 $version 이 남지 않는다", () => {
    writeRaw({ $version: 1, a: entry, b: entry });
    expect(store.removeApproval(root, "a").ok).toBe(true);
    expect(keys()).toEqual(["b"]);
  });

  it("T-1657 RV-12 $version: 2 기록은 쓰기 확인·쓰기·지우기 모두 approval_record_newer 로 거절하고 바이트 불변", () => {
    const raw = writeRaw({ $version: 2, a: entry });
    for (const result of [
      store.checkApprovalRecordWritable(root),
      store.recordApproval(root, "b", FIXED),
      store.removeApproval(root, "a"),
    ]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.cause).toBe("approval_record_newer");
    }
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(raw);
  });
});
