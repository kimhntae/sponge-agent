import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DATA_DIR_NAME,
  dataLayout,
  isReservedProjectName,
  quarantinedFiles,
} from "../../../src/core/config/data-layout.js";
import { buildDefaultDenyReadPaths } from "../../../src/core/security/sandbox-defaults.js";

/** 배치를 글자 그대로 고정한다 — 값이 바뀌면 실제 데이터 폴더를 옮겨야 한다는 뜻이다. */
describe("dataLayout — 데이터 폴더 배치", () => {
  const layout = dataLayout("/d");

  it("PM-35 T-2366 claude 가 읽을 파일의 폴더 — 상태 폴더 아래, 프로젝트 집·공용 구역 밖", () => {
    expect(layout.cliFilesDir).toBe("/d/state/cli-files");
  });

  it("PM-35 B1 T-2367 리눅스 셸 격리가 읽을 파일의 폴더 — 상태 폴더 아래, 프로젝트 집·공용 구역 밖", () => {
    expect(layout.sandboxFilesDir).toBe("/d/state/sandbox-files");
    expect(layout.sandboxFilesDir).not.toBe(layout.cliFilesDir);
    for (const open of [layout.projectsDir, layout.sharedDir]) expect(layout.sandboxFilesDir.startsWith(`${open}/`)).toBe(false);
  });

  it("OW-1 T-1884 CLI 고정 작업 폴더 둘 — state/cli-work 아래, 서로 다르고 프로젝트 집 밖", () => {
    expect(layout.oneshotCliWorkDir).toBe("/d/state/cli-work/oneshot");
    expect(layout.webSearchCliWorkDir).toBe("/d/state/cli-work/web-search");
    expect(layout.oneshotCliWorkDir).not.toBe(layout.webSearchCliWorkDir);
    for (const dir of [layout.oneshotCliWorkDir, layout.webSearchCliWorkDir]) {
      expect(dir.startsWith(layout.stateDir + path.sep)).toBe(true);
      expect(dir.startsWith(layout.projectsDir + path.sep)).toBe(false);
      expect(dir.startsWith(layout.sharedDir + path.sep)).toBe(false);
    }
  });

  it("L-1 데이터 폴더 수준의 경로", () => {
    expect({
      root: layout.root,
      configDir: layout.configDir,
      stateDir: layout.stateDir,
      projectStatesDir: layout.projectStatesDir,
      configFile: layout.configFile,
      toolPolicyFile: layout.toolPolicyFile,
      userHooksDir: layout.userHooksDir,
      projectRegistryFile: layout.projectRegistryFile,
      profilesFile: layout.profilesFile,
      modelCacheFile: layout.modelCacheFile,
      gatewayLogFile: layout.gatewayLogFile,
      gatewayBootLogFile: layout.gatewayBootLogFile,
      daemonLogFile: layout.daemonLogFile,
      gatewayPidFile: layout.gatewayPidFile,
      userSkillsDir: layout.userSkillsDir,
      projectsDir: layout.projectsDir,
      auditStateDir: layout.auditStateDir,
      auditSessionsDir: layout.auditSessionsDir,
    }).toEqual({
      root: "/d",
      configDir: "/d/config",
      stateDir: "/d/state",
      projectStatesDir: "/d/state/projects",
      configFile: "/d/config/sponge.config.json",
      toolPolicyFile: "/d/config/tool-policy.yaml",
      userHooksDir: "/d/config/hooks",
      projectRegistryFile: "/d/state/projects.json",
      profilesFile: "/d/state/profiles.json",
      modelCacheFile: "/d/state/cache/model-cache.json",
      gatewayLogFile: "/d/logs/gateway.log",
      gatewayBootLogFile: "/d/logs/gateway-boot.log",
      daemonLogFile: "/d/logs/daemon.log",
      gatewayPidFile: "/d/run/gateway.pid",
      userSkillsDir: "/d/shared/skills",
      projectsDir: "/d/projects",
      auditStateDir: "/d/state",
      auditSessionsDir: "/d/state/projects",
    });
  });

  it("T-476 cliLogFile 은 logs/cli.log 이고 gatewayLogFile 과 같은 폴더", () => {
    expect(layout.cliLogFile).toBe("/d/logs/cli.log");
    expect(path.dirname(layout.cliLogFile)).toBe(path.dirname(layout.gatewayLogFile));
  });

  it("L-1 프로젝트 폴더(집)와 프로젝트 상태 폴더", () => {
    expect(layout.projectHome("daily")).toBe("/d/projects/daily");
    expect(layout.projectState("daily")).toEqual({
      dir: "/d/state/projects/daily",
      manifestFile: "/d/state/projects/daily/project.json",
      skillApprovalsFile: "/d/state/projects/daily/skill-approvals.json",
      conversationListFile: "/d/state/projects/daily/conversations.json",
      missedInboxFile: "/d/state/projects/daily/missed-notifications.json",
      missedInboxTakenFile: "/d/state/projects/daily/missed-notifications.json.taken",
      sessionStoreFile: "/d/state/projects/daily/sessions.json",
      transcriptsDir: "/d/state/projects/daily/sessions",
      cronFile: "/d/state/projects/daily/cron.json",
      cronWatchFile: "/d/state/projects/daily/cron-watch.json",
      cronLastRunFile: "/d/state/projects/daily/cron-last-run.json",
      snapshotsDir: "/d/state/projects/daily/snapshots",
      skeletonRestoreDir: "/d/state/projects/daily/skeleton-restore",
      rollbackCandidatesFile: "/d/state/projects/daily/rollback-candidates.json",
      systemJobsFile: "/d/state/projects/daily/system-jobs.json",
      systemJobRunsFile: "/d/state/projects/daily/system-jobs-runs.jsonl",
      browserProfileDir: "/d/state/projects/daily/browser/profile",
      browserPidFile: "/d/state/projects/daily/browser/chrome.pid",
      browserSitesFile: "/d/state/projects/daily/browser-sites.json",
      browserVisitsFile: "/d/state/projects/daily/browser-visits.jsonl",
      browserStepsDir: "/d/state/projects/daily/browser-steps",
      turnPicturesDir: "/d/state/projects/daily/turn-pictures",
      receivedFilesDir: "/d/state/projects/daily/received-files",
      webGrantsFile: "/d/state/projects/daily/web-grants.json",
    });
  });

  it("PM-27 WM-02 L1 화면 찍기 단계 로그는 접속 기록 옆 — state 안, 집·프로필 밖 (T-1868)", () => {
    const state = layout.projectState("alpha");
    expect(state.browserStepsDir).toBe(path.join(state.dir, "browser-steps"));
    expect(path.dirname(state.browserStepsDir)).toBe(path.dirname(state.browserVisitsFile));
    expect(state.browserStepsDir.startsWith(`${layout.projectHome("alpha")}/`)).toBe(false);
    expect(state.browserStepsDir.startsWith(`${path.dirname(state.browserProfileDir)}/`)).toBe(false);
  });

  it("L1 받은 파일 폴더는 프로젝트 상태 폴더 아래이고 집 밖이다 (T-2398)", () => {
    const state = layout.projectState("alpha");
    expect(path.dirname(state.receivedFilesDir)).toBe(state.dir);
    expect(state.receivedFilesDir.startsWith(`${layout.projectHome("alpha")}/`)).toBe(false);
  });

  it("L2 단계 로그는 프로젝트마다 따로 (T-1868)", () => {
    const a = layout.projectState("alpha").browserStepsDir;
    const b = layout.projectState("beta").browserStepsDir;
    expect(a).not.toBe(b);
    expect(a.startsWith(`${b}/`) || b.startsWith(`${a}/`)).toBe(false);
  });

  it("T-1741 L1 뼈대 복구 지점은 그 프로젝트 상태 폴더 아래 — 봉인 구역, 집 밖", () => {
    const state = layout.projectState("daily");
    expect(path.dirname(state.skeletonRestoreDir)).toBe(state.dir);
    expect(state.skeletonRestoreDir.startsWith(`${layout.stateDir}/`)).toBe(true);
    expect(state.skeletonRestoreDir.startsWith(`${layout.projectHome("daily")}/`)).toBe(false);
  });

  it("T-1741 L2 뼈대 복구 지점과 집은 같은 데이터 폴더 뿌리 아래 — 하드 링크가 같은 파일시스템에 선다", () => {
    expect(layout.projectState("daily").skeletonRestoreDir.startsWith(`${layout.root}/`)).toBe(true);
    expect(layout.projectHome("daily").startsWith(`${layout.root}/`)).toBe(true);
  });

  it("T-1473 L1 사이트 경험 파일은 project.json(승인 기록) 바로 옆의 browser-sites.json", () => {
    const state = layout.projectState("daily");
    expect(path.dirname(state.browserSitesFile)).toBe(path.dirname(state.manifestFile));
    expect(path.basename(state.browserSitesFile)).toBe("browser-sites.json");
  });

  it("PM-27 L2 사이트 경험 파일은 브라우저 프로필 폴더 밖에 있다 — 로그인 상태 지우기와 독립", () => {
    const state = layout.projectState("daily");
    expect(state.browserSitesFile.startsWith(`${path.dirname(state.browserProfileDir)}/`)).toBe(false);
  });

  it("PM-25 L3 사이트 경험 파일은 쓰기가 통째로 거부되는 state/ 아래, 집 밖이다 — 에이전트 파일 도구로 쓰지 못한다", () => {
    const file = layout.projectState("daily").browserSitesFile;
    expect(file.startsWith(`${layout.stateDir}/`)).toBe(true);
    expect(file.startsWith(`${layout.projectHome("daily")}/`)).toBe(false);
    expect(buildDefaultDenyReadPaths({ homeDir: "/h", spongeDataDir: "/d" }).some((denied) => file.startsWith(`${denied}/`))).toBe(true);
  });

  it("L-01 접속 기록은 state/projects/<p>/browser-visits.jsonl (T-1501)", () => {
    expect(dataLayout("/root").projectState("alpha").browserVisitsFile).toBe("/root/state/projects/alpha/browser-visits.jsonl");
  });

  it("L-02 접속 기록은 프로필 폴더(browser/) 밖이고, 줄 단위라 quarantinedFiles 에는 없다 (T-1501 D6)", () => {
    const state = layout.projectState("daily");
    expect(state.browserVisitsFile.startsWith(`${path.dirname(state.browserProfileDir)}/`)).toBe(false);
    expect(path.dirname(state.browserVisitsFile)).toBe(state.dir);
    expect(quarantinedFiles(layout, "daily").map((entry) => entry.file)).not.toContain(state.browserVisitsFile);
  });

  it("PM-27 P-01 접속 기록은 읽기가 거부되는 state/ 아래, 집 밖이다 — 에이전트가 읽지도 쓰지도 못한다 (T-1501)", () => {
    const file = layout.projectState("daily").browserVisitsFile;
    expect(file.startsWith(`${layout.projectHome("daily")}/`)).toBe(false);
    expect(buildDefaultDenyReadPaths({ homeDir: "/h", spongeDataDir: "/d" }).some((denied) => file.startsWith(`${denied}/`))).toBe(true);
  });

  it("PM-27 브라우저 프로필·pid 파일은 그 프로젝트 상태 폴더(봉인 구역) 안, 집 밖이다", () => {
    const state = layout.projectState("daily");
    for (const file of [state.browserProfileDir, state.browserPidFile]) {
      expect(file.startsWith(`${layout.stateDir}/projects/daily/browser/`)).toBe(true);
      expect(file.startsWith(layout.projectHome("daily"))).toBe(false);
    }
    expect(layout.projectState("news").browserProfileDir).not.toBe(state.browserProfileDir);
  });

  it("복원 후보 파일은 그 프로젝트 상태 폴더 안에 있고 집(home) 아래가 아니다", () => {
    const file = layout.projectState("daily").rollbackCandidatesFile;
    expect(file).toBe("/d/state/projects/daily/rollback-candidates.json");
    expect(file.startsWith(`${layout.projectHome("daily")}/`)).toBe(false);
  });

  it("예약 감시 커서 파일은 그 프로젝트 상태 폴더 안(잡 파일 옆)에 있고, 공용 구역·집 밖이다", () => {
    const state = layout.projectState("daily");
    expect(path.dirname(state.cronWatchFile)).toBe(path.dirname(state.cronFile));
    expect(state.cronWatchFile.startsWith(`${layout.sharedDir}/`)).toBe(false);
    expect(state.cronWatchFile.startsWith(`${layout.projectHome("daily")}/`)).toBe(false);
  });

  it("T-229 LR-L1 마지막 실행 기록 파일은 잡 파일·감시 커서와 같은 폴더, 다른 이름", () => {
    const state = layout.projectState("daily");
    expect(state.cronLastRunFile).toBe("/d/state/projects/daily/cron-last-run.json");
    expect(path.dirname(state.cronLastRunFile)).toBe(path.dirname(state.cronWatchFile));
    expect(state.cronLastRunFile).not.toBe(state.cronWatchFile);
    expect(state.cronLastRunFile).not.toBe(state.cronFile);
  });

  it("WM-02 프로젝트 상태는 프로젝트 폴더 안에 있지 않다", () => {
    const home = layout.projectHome("daily");
    for (const value of Object.values(layout.projectState("daily"))) {
      expect(value.startsWith(home + path.sep) || value === home).toBe(false);
    }
  });

  it("L-2 순수하다 — 환경 변수를 읽지 않는다", () => {
    const before = process.env["SPONGE_DATA_DIR"];
    process.env["SPONGE_DATA_DIR"] = "/elsewhere";
    try {
      expect(dataLayout("/d").configFile).toBe("/d/config/sponge.config.json");
    } finally {
      if (before === undefined) delete process.env["SPONGE_DATA_DIR"];
      else process.env["SPONGE_DATA_DIR"] = before;
    }
  });

  it.each(["", ".", "..", "a/b", "a\\b", "../x", "/abs"])("L-3 경로 한 칸이 아닌 프로젝트 이름 %j은 거부한다", (name) => {
    expect(() => layout.projectHome(name)).toThrow();
    expect(() => layout.projectState(name)).toThrow();
  });
});

describe("dataLayout — 삭제된 프로젝트의 보관 폴더", () => {
  const layout = dataLayout("/d");
  const under = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + path.sep);

  it("L-A1 보관 폴더들의 부모", () => {
    expect(layout.archiveDir).toBe(path.join("/d", "state", "archive"));
  });

  it("L-A2 삭제 한 번의 보관 폴더", () => {
    expect(layout.projectArchive("news", "20261013-030405")).toEqual({
      dir: "/d/state/archive/news-20261013-030405",
      homeDir: "/d/state/archive/news-20261013-030405/home",
      stateDir: "/d/state/archive/news-20261013-030405/state",
      sharedDir: "/d/state/archive/news-20261013-030405/shared",
    });
  });

  it("L-A3 WM-02 보관 폴더에서도 상태는 home/ 안에 있지 않다 — 프로젝트로 읽히는 자리도 아니다", () => {
    const archive = layout.projectArchive("news", "20261013-030405");
    expect(under(archive.dir, layout.projectStatesDir)).toBe(false);
    expect(under(archive.dir, layout.projectsDir)).toBe(false);
    expect(under(archive.dir, layout.root)).toBe(true);
    expect(under(archive.dir, layout.stateDir)).toBe(true);
    expect(under(archive.stateDir, archive.homeDir)).toBe(false);
    expect(under(archive.homeDir, archive.stateDir)).toBe(false);
  });

  it("L-A4 경로 한 칸이 아닌 이름은 던진다", () => {
    for (const bad of ["", ".", "..", "a/b", "a\\b", "../x"]) {
      expect(() => layout.projectArchive(bad, "20261013-030405")).toThrow();
      expect(() => layout.projectArchive("news", bad)).toThrow();
    }
  });

  it("L-A5 순수하다 — 환경 변수를 읽지 않는다", () => {
    const before = process.env["SPONGE_DATA_DIR"];
    process.env["SPONGE_DATA_DIR"] = "/elsewhere";
    try {
      expect(dataLayout("/d").projectArchive("news", "s").dir).toBe("/d/state/archive/news-s");
    } finally {
      if (before === undefined) delete process.env["SPONGE_DATA_DIR"];
      else process.env["SPONGE_DATA_DIR"] = before;
    }
  });
});

/** 공용 구역(`shared/`) — 프로젝트별 공유 폴더와 사용자 스킬이 나란히 놓인다 (PM-18·PM-19). */
describe("dataLayout — 공용 구역", () => {
  const layout = dataLayout("/d");

  it("PM-18 PM-19 C-01 공용 구역·프로젝트 공유 폴더·사용자 스킬·보관 배치의 공유 폴더", () => {
    expect(layout.sharedDir).toBe("/d/shared");
    expect(layout.projectShared("daily")).toBe("/d/shared/daily");
    expect(layout.userSkillsDir).toBe("/d/shared/skills");
    expect(layout.projectArchive("daily", "20261013-030405").sharedDir).toBe("/d/state/archive/daily-20261013-030405/shared");
  });

  it("PM-19 C-02 예약 이름은 대소문자를 가리지 않고, 그 이름으로는 공유 폴더 경로를 만들지 않는다 (R-1)", () => {
    for (const reserved of ["skills", "Skills", "SKILLS"]) expect(isReservedProjectName(reserved), reserved).toBe(true);
    for (const free of ["daily", "skill", "skills2"]) expect(isReservedProjectName(free), free).toBe(false);
    // 값을 돌려주면 사용자 스킬 폴더가 쓰기 허용으로 나간다 — 조용히 돌려주지 않고 던진다.
    expect(() => layout.projectShared("skills")).toThrow();
    expect(() => layout.projectShared("Skills")).toThrow();
  });

  it.each(["", ".", "..", "a/b", "a\\b", "../x"])("C-01 경로 한 칸이 아닌 이름 %j으로는 공유 폴더 경로를 만들지 않는다", (name) => {
    expect(() => layout.projectShared(name)).toThrow();
  });
});

describe("dataLayout — 사용자 프로필", () => {
  it("UP-13 사용자 프로필은 공용 구역 바로 아래의 USER.md 하나다", () => {
    const layout = dataLayout("/d");
    expect(layout.userProfileFile).toBe("/d/shared/USER.md");
    expect(path.dirname(layout.userProfileFile)).toBe(layout.sharedDir);
    // 어느 프로젝트의 공유 폴더 안도 아니고, 사용자 스킬 폴더 안도 아니다.
    expect(layout.userProfileFile.startsWith(`${layout.projectShared("daily")}${path.sep}`)).toBe(false);
    expect(layout.userProfileFile.startsWith(`${layout.userSkillsDir}${path.sep}`)).toBe(false);
  });
});

describe("구조 점검의 상태 경로 (run 20261014_project-structure-review §5 B2)", () => {
  it("B2 구조 점검의 파일 넷은 프로젝트 상태 폴더 아래이고 집 밖이다", () => {
    const layout = dataLayout("/d");
    const review = layout.projectStructureReview("stocks");
    expect(review).toEqual({
      dir: "/d/state/projects/stocks/structure-review",
      stateFile: "/d/state/projects/stocks/structure-review/state.json",
      proposalFile: "/d/state/projects/stocks/structure-review/proposal.json",
      appliedFile: "/d/state/projects/stocks/structure-review/last-applied.json",
    });
    const home = layout.projectHome("stocks");
    for (const file of Object.values(review)) {
      expect(file.startsWith(`${layout.projectState("stocks").dir}${path.sep}`)).toBe(true);
      expect(file.startsWith(`${home}${path.sep}`)).toBe(false);
    }
    expect(() => layout.projectStructureReview("../x")).toThrow();
  });
});

describe("시스템 작업 상태 경로 (run 20261025_system-job-queue)", () => {
  it("전역·프로젝트 시스템 작업 파일은 상태 폴더 아래이고 프로젝트 집 밖이다", () => {
    const layout = dataLayout("/d");
    expect(layout.systemJobsFile).toBe("/d/state/system-jobs.json");
    expect(layout.systemJobRunsFile).toBe("/d/state/system-jobs-runs.jsonl");
    const state = layout.projectState("stocks");
    expect(state.systemJobsFile).toBe("/d/state/projects/stocks/system-jobs.json");
    expect(state.systemJobRunsFile).toBe("/d/state/projects/stocks/system-jobs-runs.jsonl");
    const home = layout.projectHome("stocks");
    for (const file of [layout.systemJobsFile, layout.systemJobRunsFile, state.systemJobsFile, state.systemJobRunsFile]) {
      expect(file.startsWith(`${layout.stateDir}${path.sep}`)).toBe(true);
      expect(file.startsWith(`${home}${path.sep}`)).toBe(false);
    }
  });
});

describe("quarantinedFiles — 격리되는 파일과 사용자 데이터 여부 (T-1229)", () => {
  const layout = dataLayout("/d");

  it("QF-1 전역: system-jobs·profiles 는 다시 만들어지는 상태, 비밀 목록은 사용자 데이터다", () => {
    expect(quarantinedFiles(layout)).toEqual([
      { file: layout.systemJobsFile, holdsUserData: false },
      { file: layout.profilesFile, holdsUserData: false },
      { file: layout.secretListFile, holdsUserData: true },
    ]);
  });

  it("QF-2 프로젝트: 예약·받은편지함·되돌리기 후보·대화 목록·구조 검토·웹 주소 승인(PM-33)은 사용자 데이터다", () => {
    const state = layout.projectState("daily");
    const review = layout.projectStructureReview("daily");
    const byFile = Object.fromEntries(quarantinedFiles(layout, "daily").map((entry) => [entry.file, entry.holdsUserData]));
    expect(byFile).toEqual({
      [state.cronFile]: true,
      [state.missedInboxFile]: true,
      [state.rollbackCandidatesFile]: true,
      [state.conversationListFile]: true,
      [state.webGrantsFile]: true,
      [review.stateFile]: true,
      [review.proposalFile]: true,
      [review.appliedFile]: true,
      [state.sessionStoreFile]: false,
      [state.systemJobsFile]: false,
      [state.cronLastRunFile]: false,
      [state.cronWatchFile]: false,
      [state.browserSitesFile]: false,
    });
  });
});

describe("기본 데이터 폴더 이름 (T-1540)", () => {
  it("T-1540 DD-1 기본 데이터 폴더 이름은 .sponge 이고 경로 한 칸이다", () => {
    expect(DEFAULT_DATA_DIR_NAME).toBe(".sponge");
    expect(path.basename(DEFAULT_DATA_DIR_NAME)).toBe(DEFAULT_DATA_DIR_NAME);
  });
});

describe("스킬 승인 기록의 자리 (T-1559)", () => {
  const layout = dataLayout("/d");

  it("SA-1 프로젝트 스킬 폴더는 그 프로젝트의 상태 폴더 기록으로 대응한다", () => {
    expect(layout.projectSkillsDir("a")).toBe("/d/projects/a/skills");
    expect(layout.skillApprovalsFileOf(layout.projectSkillsDir("a"))).toBe("/d/state/projects/a/skill-approvals.json");
    expect(layout.skillApprovalsFileOf(layout.projectSkillsDir("a"))).toBe(layout.projectState("a").skillApprovalsFile);
  });

  it.each([
    ["집", "/d/projects/a"],
    ["스킬 폴더 아래", "/d/projects/a/skills/x"],
    ["`..` 로 돌아가는 표기", "/d/projects/a/skills/../../b/skills"],
    ["`.` 이 낀 표기", "/d/projects/./a/skills"],
    ["끝에 / 가 붙은 표기", "/d/projects/a/skills/"],
    ["사용자 스킬", "/d/shared/skills"],
    ["데이터 폴더 밖의 같은 모양", "/x/projects/a/skills"],
    ["상대 경로", "projects/a/skills"],
    ["빈 문자열", ""],
  ])("SA-2 %s 는 어느 프로젝트로도 대응하지 않는다 (%s)", (_label, dir) => {
    expect(layout.skillApprovalsFileOf(dir)).toBeUndefined();
  });

  it("SA-2 다른 프로젝트의 스킬 폴더는 그 프로젝트로만 답한다", () => {
    expect(layout.skillApprovalsFileOf(layout.projectSkillsDir("b"))).toBe("/d/state/projects/b/skill-approvals.json");
  });

  it("WM-02 SA-3 기록은 state/ 아래이고 어느 집 아래도 아니다", () => {
    const file = layout.projectState("a").skillApprovalsFile;
    expect(file.startsWith(`${layout.stateDir}/`), file).toBe(true);
    expect(file.startsWith(`${layout.projectsDir}/`), file).toBe(false);
  });
});

describe("T-2229 턴 사진 폴더", () => {
  it("프로젝트 상태 폴더 아래에 있다", () => {
    expect(dataLayout("/d").projectState("p").turnPicturesDir).toBe("/d/state/projects/p/turn-pictures");
  });
});
