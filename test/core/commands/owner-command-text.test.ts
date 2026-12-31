/**
 * 소유자 명령 문구 한 벌 — 두 언어에 같은 키가 있고, 한국어는 옮기기 전 채널 문구 그대로다.
 */
import { describe, expect, it } from "vitest";
import { ownerCommandText, projectCreateRefusalText, projectDeleteExclusions } from "../../../src/core/commands/owner-command-text.js";
import type { ProjectCreateRefusal } from "../../../src/contracts/commands/owner-commands.js";
import { copyLeaves, HANGUL } from "../../helpers/copy-leaves.js";

describe("ownerCommandText", () => {
  it("모든 키에 ko·en 이 있고 영어 쪽에 한글이 없다", () => {
    const ko = copyLeaves(ownerCommandText("ko"));
    const en = copyLeaves(ownerCommandText("en"));
    expect(en.map(([key]) => key)).toEqual(ko.map(([key]) => key));
    for (const [key, value] of en) expect(HANGUL.test(value), key).toBe(false);
  });

  it("RPC 가 내던 bypass 거부 문장은 글자 그대로다", () => {
    const ko = ownerCommandText("ko").bypass;
    expect(ko.cliOnly).toBe("bypass는 CLI 세션에서만 켤 수 있습니다.");
    expect(ko.ownerOnly).toBe("bypass는 소유자 세션에서만 켤 수 있습니다.");
  });

  it("프로젝트 실패는 고정 사유를 그대로 싣고 힌트만 언어를 따른다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = ownerCommandText(locale).project;
      expect(text.failed("project not found: x", text.createHint("x"))).toContain("project not found: x");
    }
  });

  it("값이 들어가는 문구는 두 언어 모두 그 값을 담는다 (TG·CLI 문구 파일에서 옮겨 온 검사)", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = ownerCommandText(locale);
      expect(text.project.switched("acme", undefined)).toContain("'acme'");
      expect(text.project.created("acme", undefined)).toContain("'acme'");
      expect(text.project.created("acme", undefined)).not.toBe(text.project.switched("acme", undefined));
      // T-162 X2·X3·T7·T11: 떠난 프로젝트가 있으면 그 이름이 들어가고, 없거나 같으면 그 문장이 빠진다
      expect(text.project.created("crawl", "daily")).toContain("/project use daily");
      expect(text.project.created("crawl", undefined)).not.toContain("/project use");
      expect(text.project.created("crawl", "crawl")).toBe(text.project.created("crawl", undefined));
      expect(text.project.switched("daily", "crawl")).toContain("crawl");
      expect(text.project.switched("daily", "daily")).toBe(text.project.switched("daily", undefined));
      expect(text.project.usage).toMatch(/new <name> \[(설명|description)\]/);
      expect(text.project.createHint("acme")).toContain("/project new acme");
      expect(text.project.failed("boom", " — hint")).toContain("boom — hint");
      expect(text.project.failed("이미 있음", "")).toContain("이미 있음");
      // C-1 삭제 문구는 보관 경로를 그대로 담는다 — 옮길 것이 없었으면 경로 없이 나온다
      expect(text.project.deleted("acme", "/d/state/archive/acme-20261013-030405")).toContain("'acme'");
      expect(text.project.deleted("acme", "/d/state/archive/acme-20261013-030405")).toContain(
        "/d/state/archive/acme-20261013-030405",
      );
      expect(text.project.deleted("acme", undefined)).toContain("'acme'");
      expect(text.project.deleted("acme", undefined)).not.toContain("archive");
      // C-2 거부·실패는 서버가 준 사유를 담고 성공 문구가 아니다
      const refused = text.project.failed("cannot delete the project this channel is using: acme", text.project.switchFirstHint);
      expect(refused).toContain("cannot delete the project this channel is using: acme");
      expect(refused).toContain("/project use <name>");
      expect(refused).not.toBe(text.project.deleted("acme", undefined));
      expect(text.grants.revoked("persistent", "/outside/a")).toContain("/outside/a");
      expect(text.grants.notFound(7)).toContain("7");
      expect(text.bypass.turnedOn.split("\n")).toHaveLength(4);
      expect(text.bypass.state(true)).toBe("bypass: on");
    }
  });

  it("사용법 줄은 명령 모양을 두 언어에서 똑같이 담는다", () => {
    const ko = ownerCommandText("ko");
    const en = ownerCommandText("en");
    const shape = (s: string) => s.slice(s.indexOf("/"));
    expect(shape(en.project.usage)).toBe(shape(ko.project.usage));
    // `/bypass  또는  /bypass on|off` — 접속사만 언어를 따른다.
    expect(en.grants.usage).toContain("/grants revoke <");
    expect(ko.grants.usage).toContain("/grants revoke <");
    expect(ko.bypass.usage).toContain("/bypass on|off");
    expect(en.bypass.usage).toContain("/bypass on|off");
  });

  it("SL-08 공용·번들 읽기 전용 줄 — 이름·층·읽기 전용이 들어가고 ✓·⚠ 로 시작하지 않는다 (T-287)", () => {
    const ko = ownerCommandText("ko").skills;
    const en = ownerCommandText("en").skills;
    expect(ko.listShared("s")).toMatch(/s .*공용.*읽기 전용/);
    expect(ko.listBundled("b")).toMatch(/b .*내장.*읽기 전용/);
    expect(en.listShared("s")).toMatch(/s .*shared.*read-only/);
    expect(en.listBundled("b")).toMatch(/b .*bundled.*read-only/);
    for (const line of [ko.listShared("s"), ko.listBundled("b"), en.listShared("s"), en.listBundled("b")]) {
      expect(line.trimStart()).not.toMatch(/^[✓⚠]/);
    }
  });
});

describe("/project 표·삭제 확인 문구 (T-334 §5 X1)", () => {
  it("X1 영어 쪽의 표 머리·상대 시각·고르기·확인·취소·만료에 한글이 없고, 두 언어 모두 값이 채워진다", () => {
    for (const locale of ["ko", "en"] as const) {
      const p = ownerCommandText(locale).project;
      const lines = [
        p.table.name,
        p.table.description,
        p.table.lastActive,
        p.table.jobs,
        p.table.topic,
        p.table.age.now,
        p.table.age.minutes(5),
        p.table.age.hours(2),
        p.table.age.days(3),
        p.table.age.none,
        p.tableFooter,
        p.pickTitle,
        p.deletePick,
        p.deleteCurrentExcluded("alpha"),
        p.deleteNone,
        p.deleteConfirm("alpha", "/d/state/archive"),
        p.deleteConfirm("alpha", undefined),
        p.deleteYes,
        p.deleteNo,
        p.deleteCancelled,
        p.deleteExpired,
      ];
      for (const line of lines) {
        expect(line.trim()).not.toBe("");
        expect(line).not.toContain("{{");
        if (locale === "en") expect(HANGUL.test(line), line).toBe(false);
      }
      expect(p.deleteConfirm("alpha", "/d/state/archive")).toContain("alpha");
      expect(p.table.age.days(3)).toContain("3");
    }
  });
});

describe("project.deleteConfirm 의 보관 경로 (T-349 §5 C1~C3)", () => {
  const ARCHIVE = "/tmp/x/state/archive";
  for (const locale of ["ko", "en"] as const) {
    const p = ownerCommandText(locale).project;

    it(`C1 ${locale}: 넘긴 경로가 그대로 들어가고 고정 경로·자리표시자는 없다`, () => {
      const line = p.deleteConfirm("beta", ARCHIVE);
      expect(line).toContain("beta");
      expect(line).toContain(ARCHIVE);
      expect(line).not.toContain("~/.sponge");
      expect(line).not.toContain("{{");
    });

    it(`C2·C3 ${locale}: 경로를 모르면 경로 없는 문구 — 고정 경로를 지어내지 않는다`, () => {
      const line = p.deleteConfirm("beta", undefined);
      expect(line).toContain("beta");
      expect(line).not.toContain("{{");
      expect(line).not.toContain("~/.sponge");
      expect(line).not.toBe(p.deleteConfirm("beta", ARCHIVE));
    });
  }
});

describe("projectCreateRefusalText — 생성 거부 문구 (T-440 §5 X1~X5)", () => {
  const DIR = "/data/projects/old";
  const cases = [
    ["X1 exists", { kind: "exists" }],
    ["X2 reserved", { kind: "reserved" }],
    ["X3 invalid_name + 추천", { kind: "invalid_name", suggestion: "my_app" }],
    ["X4 invalid_name", { kind: "invalid_name" }],
    ["X5 leftover", { kind: "leftover", dirs: [DIR, "/data/shared/old"] }],
  ] as const;

  for (const locale of ["ko", "en"] as const) {
    const make = (name: string, refusal: ProjectCreateRefusal): string =>
      projectCreateRefusalText(ownerCommandText(locale), name, refusal);
    for (const [label, refusal] of cases) {
      it(`${label} ${locale}: 이름이 들어가고 자리표시가 남지 않으며 언어를 따른다`, () => {
        const line = make("my-app", refusal);
        expect(line).toContain("my-app");
        expect(line).not.toContain("{{");
        if (locale === "ko") expect(line).toMatch(HANGUL);
        else expect(line).not.toMatch(HANGUL);
      });
    }

    it(`${locale}: 다섯 문구가 서로 다르고, 추천 이름·남은 폴더 경로가 문구에 실린다`, () => {
      const lines = cases.map(([, refusal]) => make("x", refusal));
      expect(new Set(lines).size).toBe(cases.length);
      expect(make("x", { kind: "invalid_name", suggestion: "my_app" })).toContain("my_app");
      expect(make("x", { kind: "leftover", dirs: [DIR, "/data/shared/old"] })).toContain(`${DIR}, /data/shared/old`);
      expect(make("x", { kind: "exists" })).not.toContain("project already exists");
    });
  }
});

describe("T-429 고르기 목록에서 빠진 프로젝트 안내 (T1·T2·X1~X6)", () => {
  for (const locale of ["ko", "en"] as const) {
    const text = ownerCommandText(locale);
    const P = text.project;

    it(`T1·T2 ${locale}: 다른 창 문구는 이름이 여럿이어도 한 줄에 모두 담는다`, () => {
      const one = P.deleteOpenElsewhereExcluded("'a'");
      const two = P.deleteOpenElsewhereExcluded("'a', 'b'");
      expect(one).toContain("'a'");
      expect(two).toContain("'a', 'b'");
      for (const line of [one, two]) {
        expect(line).not.toContain("\n");
        expect(line).not.toContain("{{");
      }
      if (locale === "en") expect(two).not.toMatch(HANGUL);
    });

    it(`X1~X3 ${locale}: in-use 는 내 것 줄, open-elsewhere 들은 한 줄, 둘 다면 내 것 → 다른 창 순서`, () => {
      const mine = { name: "m", current: true, deletable: false, deleteRefusal: "in-use" as const };
      const a = { name: "a", current: false, deletable: false, deleteRefusal: "open-elsewhere" as const };
      const b = { name: "b", current: false, deletable: false, deleteRefusal: "open-elsewhere" as const };
      expect(projectDeleteExclusions(text, [mine])).toEqual([P.deleteCurrentExcluded("m")]);
      expect(projectDeleteExclusions(text, [a, b])).toEqual([P.deleteOpenElsewhereExcluded("'a', 'b'")]);
      expect(projectDeleteExclusions(text, [a, mine, b])).toEqual([
        P.deleteCurrentExcluded("m"),
        P.deleteOpenElsewhereExcluded("'a', 'b'"),
      ]);
    });

    it(`X4·X5 ${locale}: 이유 칸 없는 옛 행은 현재 프로젝트만 추론하고 다른 창은 추론하지 않는다`, () => {
      expect(projectDeleteExclusions(text, [{ name: "m", current: true, deletable: false }])).toEqual([P.deleteCurrentExcluded("m")]);
      expect(projectDeleteExclusions(text, [{ name: "x", current: false, deletable: false }])).toEqual([]);
    });

    it(`X6 ${locale}: 모두 지울 수 있거나 빈 목록이면 안내 없음`, () => {
      expect(projectDeleteExclusions(text, [{ name: "x", current: false, deletable: true }])).toEqual([]);
      expect(projectDeleteExclusions(text, [])).toEqual([]);
    });
  }
});

describe("T-1617 project.unreadable", () => {
  it("T-1617 B9-T1 ko·en 모두 있고 비지 않으며 sponge doctor 를 담고, en 에 한글이 없다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = ownerCommandText(locale).project.unreadable;
      expect(text.length).toBeGreaterThan(0);
      expect(text).toContain("sponge doctor");
      expect(text).not.toBe(ownerCommandText(locale).project.none);
    }
    expect(HANGUL.test(ownerCommandText("en").project.unreadable)).toBe(false);
  });
});


describe("T-2104 project.pickHint", () => {
  it("C1 전환 목록의 안내는 생성·삭제 명령을 그대로 적는다 (ko·en)", () => {
    expect(ownerCommandText("ko").project.pickHint).toBe("새로 만들기: /project new <이름> · 지우기: /project delete");
    expect(ownerCommandText("en").project.pickHint).toBe("Create: /project new <name> · Delete: /project delete");
  });
});

describe("T-2424 project.draftNotRequested", () => {
  it("T2424-K0 ko·en 모두 있고, 초안을 쓰고 있다는 문구와 다르다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = ownerCommandText(locale).project;
      expect(text.draftNotRequested.trim()).not.toBe("");
      expect(text.draftNotRequested).not.toBe(text.drafting);
    }
  });
});
