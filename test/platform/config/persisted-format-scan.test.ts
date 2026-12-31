import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import {
  findNewerFormatFiles,
  GLOBAL_PERSISTED_FILES,
  PROJECT_PERSISTED_FILES,
} from "../../../src/platform/config/persisted-format-scan.js";
import { createManifest } from "../../../src/platform/projects/templates.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dataDir: string;
let layout: DataLayout;

beforeEach(() => {
  dataDir = makeTempDir("persisted-scan-");
  layout = dataLayout(dataDir);
});
afterEach(() => cleanupDir(dataDir));

const write = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

const where = (projectId: string) => ({ state: layout.projectState(projectId), review: layout.projectStructureReview(projectId) });

describe("persisted-format-scan — 대상 파일 표 (T-1542)", () => {
  it("T-1542 표는 상태 폴더의 JSON 저장소 전부 — 설정 파일·모델 캐시·줄 단위 파일은 뺀다", () => {
    expect(GLOBAL_PERSISTED_FILES.map((e) => path.relative(layout.stateDir, e.fileOf(layout))).sort()).toEqual(
      ["profiles.json", "projects.json", "secret-values.json", "secrets.json", "system-jobs.json"].sort(),
    );
    const state = layout.projectState("p");
    expect(PROJECT_PERSISTED_FILES.map((e) => path.relative(state.dir, e.fileOf(where("p")))).sort()).toEqual(
      [
        "browser-sites.json",
        "conversations.json",
        "cron-last-run.json",
        "cron-watch.json",
        "cron.json",
        "missed-notifications.json",
        "missed-notifications.json.taken",
        "project.json",
        "rollback-candidates.json",
        "sessions.json",
        "skill-approvals.json",
        path.join("structure-review", "last-applied.json"),
        path.join("structure-review", "proposal.json"),
        path.join("structure-review", "state.json"),
        "system-jobs.json",
        "web-grants.json",
      ].sort(),
    );
  });
});

describe("findNewerFormatFiles (T-1542)", () => {
  it("T-1542 정상 파일만 있으면 아무것도 없다", () => {
    write(layout.projectState("p").cronFile, { version: 2, jobs: [] });
    write(layout.systemJobsFile, { version: 1, jobs: {} });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });

  it("T-1542 깨진 파일은 이 훑기의 대상이 아니다", () => {
    write(layout.projectState("p").cronFile, "{ not json");
    write(layout.projectState("p").cronLastRunFile, { version: 1, runs: 5 });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });

  it.each([
    ["projects.json", () => layout.projectRegistryFile, { projects: {}, lastProject: {}, futureField: 1 }, undefined],
    ["system-jobs.json(전역)", () => layout.systemJobsFile, { version: 2, jobs: {} }, undefined],
    ["project.json", () => layout.projectState("p").manifestFile, { ...createManifest({ name: "p" }), futureField: 1 }, "p"],
    ["conversations.json", () => layout.projectState("p").conversationListFile, { version: 2, conversations: {} }, "p"],
    ["conversations.json(모르는 최상위 칸, T-1628)", () => layout.projectState("p").conversationListFile, { version: 1, conversations: {}, futureField: 1 }, "p"],
    ["cron.json", () => layout.projectState("p").cronFile, { version: 3, jobs: [] }, "p"],
    ["cron-last-run.json", () => layout.projectState("p").cronLastRunFile, { version: 2, runs: {} }, "p"],
    ["cron-watch.json", () => layout.projectState("p").cronWatchFile, { version: 2, cursors: {} }, "p"],
    ["missed-notifications.json", () => layout.projectState("p").missedInboxFile, { items: [], dropped: 0, futureField: 1 }, "p"],
    ["rollback-candidates.json", () => layout.projectState("p").rollbackCandidatesFile, { version: 2, items: [] }, "p"],
    ["browser-sites.json", () => layout.projectState("p").browserSitesFile, { version: 2, sites: [] }, "p"],
    ["web-grants.json", () => layout.projectState("p").webGrantsFile, { version: 2, grants: [] }, "p"],
    ["structure-review/state.json", () => layout.projectStructureReview("p").stateFile, { version: 2 }, "p"],
  ])("T-1542 %s 가 더 새 모양이면 그 파일 하나만 잡힌다", (_label, fileOf, value, projectId) => {
    write(fileOf(), value);
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => [f.path, f.projectId])).toEqual([[fileOf(), projectId]]);
  });

  it("T-1635 SC-1635-1 cron.json 의 job 안 모르는 칸은 더 새 파일이 아니다 — 훑기에 잡히지 않는다", () => {
    const job = { id: "cron:a", name: "n", schedule: { kind: "cron", expr: "0 8 * * *" }, message: "m", sessionKey: "project:p:main", futureField: 1 };
    write(layout.projectState("p").cronFile, { version: 2, jobs: [job] });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });

  it("T-1635 SC-1635-2 cron.json 의 최상위 모르는 칸은 그대로 더 새 파일로 잡힌다", () => {
    write(layout.projectState("p").cronFile, { version: 2, jobs: [], futureTop: 1 });
    expect(findNewerFormatFiles(layout).map((f) => [f.path, f.projectId])).toEqual([[layout.projectState("p").cronFile, "p"]]);
  });

  it("T-1542 project.json 은 manifest 의 필수 칸이 맞을 때만이 아니라 모르는 칸만으로도 잡힌다 — 은퇴 칸은 잡히지 않는다", () => {
    write(layout.projectState("p").manifestFile, { repoPath: "/old" });
    // A retired key is stripped before the check; what is left is judged on its own (here: missing fields → broken).
    expect(findNewerFormatFiles(layout).map((f) => f.name)).toEqual([]);
  });

  it("T-1542 skill-approvals.json 의 항목 안 모르는 칸도 잡힌다", () => {
    write(layout.projectState("p").skillApprovalsFile, { s: { approvedAt: "x", futureField: 1 } });
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => f.name)).toEqual(["skill-approvals.json"]);
    // T-1616: 그 줄만 "그 프로젝트의 스킬이 전부 꺼짐" 결과를 단다.
    expect(found[0]?.consequence).toBe("project_skills_off");
  });

  it("T-1657 RV-11 skill-approvals.json 의 $version 이 아는 판보다 높으면 판 newer 로 잡힌다", () => {
    write(layout.projectState("p").skillApprovalsFile, { $version: 2, s: { approvedAt: "x" } });
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => f.name)).toEqual(["skill-approvals.json"]);
    expect(found[0]?.newer).toEqual({ kind: "version", found: 2, known: 1 });
  });

  it("T-1616 consequence 를 단 대상 파일은 승인 기록 하나뿐", () => {
    expect(PROJECT_PERSISTED_FILES.filter((entry) => entry.consequence !== undefined)).toHaveLength(1);
    expect(GLOBAL_PERSISTED_FILES.filter((entry) => entry.consequence !== undefined)).toHaveLength(0);
    write(layout.projectState("p").cronFile, { version: 99, jobs: [] });
    expect(findNewerFormatFiles(layout).find((f) => f.name === "cron.json")?.consequence).toBeUndefined();
  });

  it("T-1542 이름은 범위 안 경로라 프로젝트 이름이 없다", () => {
    write(layout.projectStructureReview("secretproj").proposalFile, { version: 2, ops: [] });
    const [found] = findNewerFormatFiles(layout);
    expect(found?.name).toBe(path.join("structure-review", "proposal.json"));
    expect(found?.name).not.toContain("secretproj");
    expect(found?.projectId).toBe("secretproj");
  });
});

describe("findNewerFormatFiles — 판 칸 없던 사용자 데이터 파일의 version (T-1627)", () => {
  const newGrantMode = () => ({ ...createManifest({ name: "p" }), version: 2, grants: [{ path: "/x", mode: "execute" }] });
  it.each([
    ["projects.json", () => layout.projectRegistryFile, { version: 2, projects: {}, lastProject: {} }, undefined],
    ["project.json", () => layout.projectState("p").manifestFile, { ...createManifest({ name: "p" }), version: 2 }, "p"],
    ["project.json(새 grant mode 와 함께)", () => layout.projectState("p").manifestFile, newGrantMode(), "p"],
    ["missed-notifications.json", () => layout.projectState("p").missedInboxFile, { version: 2, items: [], dropped: 0 }, "p"],
    [
      "missed-notifications.json(새 알림 kind 와 함께)",
      () => layout.projectState("p").missedInboxFile,
      { version: 2, items: [{ kind: "futureKind", sessionKey: "k", text: "t", ts: 1 }], dropped: 0 },
      "p",
    ],
    [
      "missed-notifications 받아 간 파일",
      () => layout.projectState("p").missedInboxTakenFile,
      { version: 2, items: [], dropped: 0 },
      "p",
    ],
  ])("T-1627 PFS-V-1 %s 의 version 2 는 깨짐이 아니라 더 새 파일로 잡힌다 — 판으로", (_label, fileOf, value, projectId) => {
    write(fileOf(), value);
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => [f.path, f.projectId, f.newer.kind])).toEqual([[fileOf(), projectId, "version"]]);
  });

  it.each([
    ["projects.json", () => layout.projectRegistryFile, { projects: {}, lastProject: {} }],
    ["project.json", () => layout.projectState("p").manifestFile, createManifest({ name: "p" })],
    ["missed-notifications.json", () => layout.projectState("p").missedInboxFile, { items: [], dropped: 0 }],
  ])("T-1627 PFS-V-2 %s 의 version 없음·version 1 은 더 새 파일이 아니다", (_label, fileOf, value) => {
    for (const v of [value, { ...value, version: 1 }]) {
      write(fileOf(), v);
      expect(findNewerFormatFiles(layout)).toEqual([]);
    }
  });
});

describe("findNewerFormatFiles — sessions.json·profiles.json 의 $version (T-1737)", () => {
  const seat = { sessionId: "s1", updatedAt: 1 };
  const profile = { profileId: "anthropic:a", errorCount: 0 };

  it("T-1737 SC1 sessions.json 의 $version 이 아는 판보다 높으면 판 newer 로 잡힌다", () => {
    write(layout.projectState("p").sessionStoreFile, { $version: 2, "agent:p:cli": seat });
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => [f.name, f.projectId])).toEqual([["sessions.json", "p"]]);
    expect(found[0]?.newer).toEqual({ kind: "version", found: 2, known: 1 });
  });

  it("T-1737 SC2 표지 없음·$version:1 인 sessions.json 은 잡히지 않는다", () => {
    write(layout.projectState("p").sessionStoreFile, { "agent:p:cli": seat });
    write(layout.projectState("q").sessionStoreFile, { $version: 1, "agent:q:cli": seat });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });

  it("T-1737 SC3 profiles.json 의 $version 이 아는 판보다 높으면 판 newer 로 잡힌다", () => {
    write(layout.profilesFile, { $version: 2, "anthropic:a": profile });
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => [f.name, f.projectId])).toEqual([["profiles.json", undefined]]);
    expect(found[0]?.newer).toEqual({ kind: "version", found: 2, known: 1 });
  });

  it("T-1737 SC4 표지 없음·$version:1 인 profiles.json, 표지가 깨진 sessions.json 은 잡히지 않는다", () => {
    write(layout.profilesFile, { $version: 1, "anthropic:a": profile });
    write(layout.projectState("p").sessionStoreFile, { $version: 0, "agent:p:cli": seat });
    expect(findNewerFormatFiles(layout)).toEqual([]);
    write(layout.profilesFile, { "anthropic:a": profile });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });
});

describe("persisted-format-scan — 옮기지 못한 옛 판 (T-1732)", () => {
  it("T-1732 SO-1 프로젝트 cron.json version 1 은 older 로 잡힌다", () => {
    const file = layout.projectState("p").cronFile;
    write(file, { version: 1, jobs: [] });
    const found = findNewerFormatFiles(layout);
    expect(found.map((f) => [f.path, f.name, f.projectId])).toEqual([[file, "cron.json", "p"]]);
    expect(found[0]?.newer).toEqual({ kind: "older", found: 1, known: 2 });
  });

  it("T-1732 SO-2 version 0·version 없음은 깨짐이라 잡히지 않는다", () => {
    write(layout.projectState("p").cronFile, { version: 0, jobs: [] });
    write(layout.projectState("q").cronFile, { jobs: [] });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });

  it("T-1732 SO-3 현재 판 cron.json 은 잡히지 않는다", () => {
    write(layout.projectState("p").cronFile, { version: 2, jobs: [] });
    expect(findNewerFormatFiles(layout)).toEqual([]);
  });

  it("T-1732 SO-4 아직 어느 파일 종류도 옮기는 단계를 갖지 않는다 — 배포 뒤 첫 포맷 변경이 이 행을 고친다", () => {
    expect([...GLOBAL_PERSISTED_FILES, ...PROJECT_PERSISTED_FILES].filter((e) => e.upgrade !== undefined)).toEqual([]);
  });
});
