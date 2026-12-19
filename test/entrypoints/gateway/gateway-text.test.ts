/**
 * T-401 — provider 키 없음 경고 문장. 문장은 gateway 카탈로그에, 키 이름 목록의 "또는" 이음은 언어마다 다르다.
 * 기대값은 손으로 쓴다.
 */
import { describe, expect, it } from "vitest";
import { gatewayText, type WriteFailureStore } from "../../../src/entrypoints/gateway/gateway-text.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";

describe("T-401 noApiKeys", () => {
  it("K1 영어 — 이름 하나", () => {
    expect(gatewayText("en").noApiKeys(["A"])).toBe("No API keys found. Set at least one of A.");
  });

  it("K2 영어 — 이름 셋은 A, B, or C", () => {
    expect(gatewayText("en").noApiKeys(["A", "B", "C"])).toBe("No API keys found. Set at least one of A, B, or C.");
  });

  it("K3 한국어 — 이름 셋은 A, B 또는 C", () => {
    expect(gatewayText("ko").noApiKeys(["A", "B", "C"])).toBe(
      "API 키가 없습니다. A, B 또는 C 중 하나 이상을 설정해 주세요.",
    );
  });

  it("K4 한국어 — 이름 하나, 어떤 결과에도 자리표시가 남지 않는다", () => {
    expect(gatewayText("ko").noApiKeys(["A"])).toBe("API 키가 없습니다. A 중 하나 이상을 설정해 주세요.");
    for (const locale of ["ko", "en"] as const) {
      for (const names of [["A"], ["A", "B"], ["A", "B", "C"]]) {
        expect(gatewayText(locale).noApiKeys(names)).not.toContain("{{");
      }
    }
  });
});

describe("T-1521 exposedWithoutToken", () => {
  it("X-1 두 언어 모두 비어 있지 않고 자리표시가 남지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = gatewayText(locale).exposedWithoutToken;
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain("{");
      expect(text).not.toContain("%s");
    }
  });

  it("X-2 한국어는 한글을 담고 영어는 담지 않는다", () => {
    expect(gatewayText("ko").exposedWithoutToken).toMatch(/[가-힣]/);
    expect(gatewayText("en").exposedWithoutToken).not.toMatch(/[가-힣]/);
  });
});

describe("T-1520 projectRegistryUnreadable", () => {
  it("C2 두 언어 모두 파일 경로를 담고 자리표시가 남지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = gatewayText(locale).projectRegistryUnreadable("/x/state/projects.json");
      expect(text).toContain("/x/state/projects.json");
      expect(text).not.toContain("{{");
    }
    expect(gatewayText("ko").projectRegistryUnreadable("/p")).toMatch(/[가-힣]/);
    expect(gatewayText("en").projectRegistryUnreadable("/p")).not.toMatch(/[가-힣]/);
  });
});

describe("T-1616 newerFormatFiles — 승인 기록 줄에만 '스킬이 전부 꺼짐'", () => {
  it("승인 기록 줄 끝에만 붙고, 다른 줄·머리 문장·문자열 입력은 지금 그대로", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = gatewayText(locale);
      const plain = text.newerFormatFiles(["/s/p/cron.json"]);
      expect(text.newerFormatFiles([{ path: "/s/p/cron.json" }])).toBe(plain);
      const mixed = text.newerFormatFiles([
        { path: "/s/p/cron.json" },
        { path: "/s/p/skill-approvals.json", consequence: "project_skills_off" },
      ]);
      const lines = mixed.split("\n");
      expect(lines).toContain("- /s/p/cron.json");
      const approvalLine = lines.find((l) => l.startsWith("- /s/p/skill-approvals.json"));
      expect(approvalLine).toBeDefined();
      expect(approvalLine).not.toBe("- /s/p/skill-approvals.json");
      expect(mixed.split("\n")[0]).toBe(plain.split("\n")[0]?.replace("1", "2"));
    }
    expect(gatewayText("ko").newerFormatFiles([{ path: "/a", consequence: "project_skills_off" }])).toContain("스킬이 전부 꺼져");
    expect(gatewayText("en").newerFormatFiles([{ path: "/a", consequence: "project_skills_off" }])).toContain("every skill of that project is off");
    expect(gatewayText("ko").newerFormatFiles(["/a"])).not.toContain("스킬");
  });
});

describe("T-1737 newerFormatFiles — 모르는 칸만 있는 파일은 방향을 단정하지 않는다", () => {
  const VERSION = { kind: "version", found: 2, known: 1 } as const;
  const FIELDS = { kind: "fields", paths: ["/x"] } as const;

  it("T-1737 G1 판이 높은 파일만이면 문자열이 지금과 같다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = gatewayText(locale);
      expect(text.newerFormatFiles([{ path: "/s/p/cron.json", newer: VERSION }])).toBe(text.newerFormatFiles(["/s/p/cron.json"]));
    }
  });

  it("T-1737 G2 모르는 칸만 있는 파일은 새 리드 — '더 새 sponge 가 쓴 파일' 리드가 없다", () => {
    const ko = gatewayText("ko").newerFormatFiles([{ path: "/s/p/cron.json", newer: FIELDS }]);
    expect(ko.split("\n")[0]).toContain("이 버전이 모르는 칸이 있는 파일 1개 — 더 새 sponge 가 썼거나 손으로 고친 파일입니다");
    expect(ko).not.toContain("더 새 sponge 가 쓴 파일");
    expect(ko.split("\n")).toContain("- /s/p/cron.json");
  });

  it("T-1737 G3 둘 다면 판 묶음 → 칸 묶음, 빈 줄 하나로 잇고 파일은 제 묶음에만", () => {
    const text = gatewayText("ko");
    const both = text.newerFormatFiles([
      { path: "/s/fields.json", newer: FIELDS },
      { path: "/s/version.json", newer: VERSION },
    ]);
    const [versionGroup, fieldsGroup, ...rest] = both.split("\n\n");
    expect(rest).toEqual([]);
    expect(versionGroup).toBe(text.newerFormatFiles([{ path: "/s/version.json", newer: VERSION }]));
    expect(fieldsGroup).toBe(text.newerFormatFiles([{ path: "/s/fields.json", newer: FIELDS }]));
    expect(versionGroup).not.toContain("/s/fields.json");
    expect(fieldsGroup).not.toContain("/s/version.json");
  });

  it("T-1737 G4 승인 기록 꼬리는 어느 묶음에서도 붙는다", () => {
    for (const newer of [VERSION, FIELDS]) {
      const out = gatewayText("ko").newerFormatFiles([{ path: "/a", consequence: "project_skills_off", newer }]);
      expect(out).toContain("스킬이 전부 꺼져");
    }
  });

  it("T-1737 G5 en 로캘의 칸 묶음은 en 문구, 한글 없음", () => {
    const en = gatewayText("en").newerFormatFiles([{ path: "/a", newer: FIELDS }]);
    expect(en).toContain("fields this version does not know");
    expect(en).not.toMatch(/[가-힣]/);
  });

  const OLDER = { kind: "older", found: 1, known: 2 } as const;

  it("T-1732 GT-1 옮기지 못한 옛 판은 제 리드 — '더 새 sponge'·'새 버전으로 올리면' 이 없다", () => {
    const ko = gatewayText("ko").newerFormatFiles([{ path: "/s/p/cron.json", newer: OLDER }]);
    expect(ko.split("\n")[0]).toContain("옛 판인데 옮기지 못한 파일 1개");
    expect(ko).toContain("읽기 전용");
    expect(ko).toContain("Gateway 로그");
    expect(ko).not.toContain("더 새 sponge");
    expect(ko).not.toContain("새 버전으로 올리면");
    expect(ko.split("\n")).toContain("- /s/p/cron.json");
  });

  it("T-1732 GT-2 en 옛 판 묶음은 en 문구, 한글 없음, 개수 치환", () => {
    const en = gatewayText("en").newerFormatFiles([
      { path: "/a", newer: OLDER },
      { path: "/b", newer: OLDER },
    ]);
    expect(en).toContain("2 file(s) are in an older format");
    expect(en).not.toContain("{{");
    expect(en).not.toMatch(/[가-힣]/);
  });

  it("T-1732 GT-3 세 묶음은 판 → 칸 → 옛 판, 파일은 제 묶음에만", () => {
    const text = gatewayText("ko");
    const all = text.newerFormatFiles([
      { path: "/s/older.json", newer: OLDER },
      { path: "/s/fields.json", newer: FIELDS },
      { path: "/s/version.json", newer: VERSION },
    ]);
    const groups = all.split("\n\n");
    expect(groups).toEqual([
      text.newerFormatFiles([{ path: "/s/version.json", newer: VERSION }]),
      text.newerFormatFiles([{ path: "/s/fields.json", newer: FIELDS }]),
      text.newerFormatFiles([{ path: "/s/older.json", newer: OLDER }]),
    ]);
    expect(groups[2]).not.toContain("/s/version.json");
    expect(groups[0]).not.toContain("/s/older.json");
  });
});

describe("T-1550 channelReceiveFailed", () => {
  it("RFN-05 채널 이름과 로그 경로가 들어가고, sponge gateway status 의 폴링 경고와 같은 꼴이다", () => {
    expect(gatewayText("ko").channelReceiveFailed("Telegram", "/l/daemon.log")).toBe(
      "⚠️ Telegram 폴링이 멈췄습니다 — 다시 연결하지 못해 메시지를 받지 못합니다. 원인을 고친 뒤 Gateway 를 다시 시작하세요(sponge gateway restart). 로그를 확인하세요: /l/daemon.log",
    );
    expect(gatewayText("en").channelReceiveFailed("Telegram", "/l/daemon.log")).toBe(
      "⚠️ Telegram polling has stopped — it could not reconnect, so messages are not being received. Fix the cause, then restart the Gateway (sponge gateway restart). Check the log: /l/daemon.log",
    );
  });
});

describe("T-1824 statusNotices — 상태판 문장", () => {
  const LOG = "/data/logs/gateway.log";
  const STORES: WriteFailureStore[] = [
    "gatewayLog",
    "transcript",
    "sessionStore",
    "profileStore",
    "cronLastRun",
    "systemJobState",
    "missedInbox",
  ];

  it.each(["ko", "en"] as const)("SN-T1 (%s) CLI 가 스스로 내는 줄은 CLI 의 문장과 글자 그대로 같다", (locale) => {
    const board = gatewayText(locale).statusNotices;
    const cli = spongeText(locale).gateway.status;
    expect(board.projectRegistryUnreadable("/d/projects.json")).toBe(cli.projectRegistryUnreadable("/d/projects.json"));
    expect(board.writeErrors.gatewayLog(3, LOG)).toBe(cli.logWriteErrors(3, LOG));
    expect(board.writeErrors.transcript(2, LOG)).toBe(cli.transcriptWriteErrors(2, LOG));
    expect(board.writeErrors.sessionStore(1, LOG)).toBe(cli.sessionStoreWriteErrors(1, LOG));
    expect(board.writeErrors.profileStore(7, LOG)).toBe(cli.profileStoreWriteErrors(7, LOG));
    const files = [{ path: "/d/state/a/cron.json", newer: { kind: "version" as const } }];
    expect(board.newerFormatFiles(files)).toBe(cli.newerFormatFiles(files));
  });

  it.each(["ko", "en"] as const)("SN-T2 (%s) 새 문장은 수·저장소 이름·경로를 모두 담고, en 에는 한글이 없다", (locale) => {
    const board = gatewayText(locale).statusNotices;
    for (const store of ["cronLastRun", "systemJobState", "missedInbox"] as const) {
      const line = board.writeErrors[store](42, LOG);
      expect(line).toContain("42");
      expect(line).toContain(LOG);
    }
    for (const store of STORES) {
      const owner = board.firstWriteFailure[store](LOG);
      expect(owner).toContain(LOG);
      expect(owner).not.toContain("{{");
    }
    expect(board.reported("⚠️ 원래 알림")).toContain("⚠️ 원래 알림");
    if (locale === "en") {
      for (const store of STORES) expect(board.firstWriteFailure[store](LOG)).not.toMatch(/[가-힣]/);
      expect(board.writeErrors.missedInbox(1, LOG)).not.toMatch(/[가-힣]/);
      expect(board.reported("x")).not.toMatch(/[가-힣]/);
    }
  });

  it.each(["ko", "en"] as const)("SN-T3 (%s) 저장소 이름 일곱은 서로 다르다", (locale) => {
    const board = gatewayText(locale).statusNotices;
    const owners = STORES.map((store) => board.firstWriteFailure[store](LOG));
    expect(new Set(owners).size).toBe(STORES.length);
  });
});

