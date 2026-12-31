import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { claudeSandboxSettings } from "../../../../src/adapters/providers/claudecode/sandbox-claude-settings.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../../helpers/guide-boundary-fixture.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const spec = { writePaths: ["/proj"], denyWritePaths: [], denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null };

function parse(failIfUnavailable = true): Record<string, any> {
  return claudeSandboxSettings(spec, failIfUnavailable);
}

describe("claudeSandboxSettings", () => {
  it("유효한 JSON을 낸다", () => {
    expect(JSON.parse(JSON.stringify(claudeSandboxSettings(spec, true)))).toEqual(claudeSandboxSettings(spec, true));
  });

  it("T-1753 CR-S1 핵심 경로 뿌리 축은 소비만 하고 설정에 내지 않는다", () => {
    expect(claudeSandboxSettings({ ...spec, denyUnlinkRoots: ["/", "/home/u"] }, true)).toEqual(claudeSandboxSettings(spec, true));
  });

  it("샌드박스를 켠다", () => {
    expect(parse().sandbox.enabled).toBe(true);
  });

  // 이 값이 기본값(true)이면 프롬프트 텍스트 한 줄로 모델이
  // dangerouslyDisableSandbox를 써서 스스로 빠져나간다. 나머지 설정이 전부
  // 무의미해지는 단일 지점이라 하드코딩이며, 회귀를 여기서 고정한다.
  it("allowUnsandboxedCommands를 항상 false로 고정한다", () => {
    expect(parse(true).sandbox.allowUnsandboxedCommands).toBe(false);
    expect(parse(false).sandbox.allowUnsandboxedCommands).toBe(false);
  });

  it("failIfUnavailable을 인자대로 반영한다", () => {
    expect(parse(true).sandbox.failIfUnavailable).toBe(true);
    expect(parse(false).sandbox.failIfUnavailable).toBe(false);
  });

  it("경로를 filesystem 섹션에 싣는다", () => {
    const settings = parse();
    expect(settings.sandbox.filesystem.allowWrite).toEqual(["/proj"]);
    expect(settings.sandbox.filesystem.denyRead).toEqual(["/home/u/.ssh"]);
  });

  // 커널 샌드박스는 서브프로세스만 감싼다. Read/Edit는 claude 프로세스 안에서
  // 돌아 커널이 닿지 않으므로 권한 규칙으로 따로 막아야 한다.
  it("in-process 도구용 permissions.deny 규칙을 함께 낸다", () => {
    const deny: string[] = parse().permissions.deny;
    expect(deny).toContain("Read(//home/u/.ssh/**)");
    expect(deny).toContain("Edit(//home/u/.ssh/**)");
  });

  it("denyReadPaths가 비면 deny 규칙도 비운다", () => {
    const settings: Record<string, any> = claudeSandboxSettings({ writePaths: ["/p"], denyWritePaths: [], denyReadPaths: [], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null }, true);
    expect(settings.permissions.deny).toEqual([]);
  });

  it("PM-06 denyOutboundPort가 null이면 sandbox.network 키 자체를 내지 않는다", () => {
    expect(parse().sandbox.network).toBeUndefined();
  });

  it("PM-06 denyOutboundPort가 설정되면 claudecode settings에 deniedDomains가 채워진다", () => {
    const settings: Record<string, any> = claudeSandboxSettings({ ...spec, denyOutboundPorts: [4317], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null }, true);
    expect(settings.sandbox.network.deniedDomains).toEqual(["127.0.0.1:4317", "[::1]:4317"]);
  });

  it("T-2361 MCP 서버 포트도 빼지 않고 deniedDomains 에 든다", () => {
    const settings: Record<string, any> = claudeSandboxSettings({ ...spec, denyOutboundPorts: [4317, 4318], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null }, true);
    expect(settings.sandbox.network.deniedDomains).toEqual(["127.0.0.1:4317", "[::1]:4317", "127.0.0.1:4318", "[::1]:4318"]);
  });

  it("PM-27 R-2 조종 포트까지 목록의 포트마다 deniedDomains 두 줄 — 목록 순서대로", () => {
    const settings: Record<string, any> = claudeSandboxSettings({ ...spec, denyOutboundPorts: [4317, 51001, 51002], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null }, true);
    expect(settings.sandbox.network.deniedDomains).toEqual([
      "127.0.0.1:4317", "[::1]:4317", "127.0.0.1:51001", "[::1]:51001", "127.0.0.1:51002", "[::1]:51002",
    ]);
  });
});

/**
 * 쓰기 carve-out 매핑 (2026-09-18).
 *
 * 이 소비자는 축이 늘어도 **빠뜨린 채 컴파일된다** — `denyReadPaths`만 매핑하던 상태가
 * 그 실례였다. `assertAllAxesConsumed`가 컴파일 시점에, 이 테스트가 런타임에 잡는다.
 */
describe("claudeSandboxSettings — 쓰기 carve-out", () => {
  const carved = {
    writePaths: ["/proj"],
    denyWritePaths: ["/proj/memory.md"],
    denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [],
    denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };
  const settings: Record<string, any> = claudeSandboxSettings(carved, true);

  it("carve-out을 쓰기 권한 거부 규칙으로 옮긴다", () => {
    expect(settings.permissions.deny).toContain("Edit(//proj/memory.md)");
    expect(settings.permissions.deny).toContain("Edit(//proj/memory.md/**)");
  });

  /** 개인층 **읽기**는 예약 실행에서도 열려 있어야 한다. */
  it("carve-out을 읽기 거부로 옮기지 않는다", () => {
    expect(
      (settings.permissions.deny as string[]).some((rule) => rule.startsWith("Read(//proj/memory.md")),
    ).toBe(false);
    expect(settings.sandbox.filesystem.denyRead).not.toContain("/proj/memory.md");
  });

  it("쓰기 allowlist 자체는 좁히지 않는다 — 축이 다르다", () => {
    expect(settings.sandbox.filesystem.allowWrite).toEqual(["/proj"]);
  });
});

/**
 * 가드레일 자기 수정 방어(G1) — protected set이 denyWritePaths를 통해 claudecode
 * `--settings`까지 전파되는가 (design.md §3 D3 "유일한 통로"). 메커니즘은 위
 * "쓰기 carve-out" describe와 동일 — 이 테스트는 그 경로가 protected set에도
 * 새 코드 없이 그대로 성립함을 명시적으로 고정한다.
 */
describe("claudeSandboxSettings — protected set(설정·훅) 전파 (design §3 D3)", () => {
  const protectedSpec = {
    writePaths: ["/work/myrepo"],
    denyWritePaths: [
      "/home/u/.sponge/sponge.config.json",
      "/home/u/.sponge/hooks",
      "/work/myrepo/hooks",
      "/work/myrepo/sponge.config.json",
    ],
    denyReadPaths: [], allowReadPaths: [],
    denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };
  const settings: Record<string, any> = claudeSandboxSettings(protectedSpec, true);

  it.each(protectedSpec.denyWritePaths)("%s 에 Edit 거부 규칙 쌍(p · p/**)이 생긴다", (target) => {
    expect(settings.permissions.deny).toContain(`Edit(/${target})`);
    expect(settings.permissions.deny).toContain(`Edit(/${target}/**)`);
  });

  it("C-6 경로당 Edit 2개 = 8규칙, 쓰기 거부는 Edit 하나의 형식뿐이다", () => {
    const deny = settings.permissions.deny as string[];
    expect(deny).toHaveLength(8);
    expect(new Set(deny.map((rule) => rule.split("(")[0]))).toEqual(new Set(["Edit"]));
  });
});

/**
 * D6 — Claude Code 권한 규칙 형식.
 * code.claude.com/docs/en/permissions: 절대경로는 `//`, 파일 규칙은 Read·Edit만 조회,
 * gitignore 문법이라 `p/**`는 `p` 자신을 매칭하지 않는다.
 */
describe("D6 — 규칙 형식(Edit만 · // 접두 · p + p/**)", () => {
  const canonical = {
    writePaths: ["/proj"],
    denyWritePaths: ["/proj/project.json"],
    denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [],
    denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };
  const settings: Record<string, any> = claudeSandboxSettings(canonical, true);
  const deny = settings.permissions.deny as string[];

  it("C-1 Write( 규칙은 하나도 없다", () => {
    expect(deny.filter((rule) => rule.startsWith("Write("))).toHaveLength(0);
  });

  it("C-2 모든 규칙이 // 절대경로로 시작한다 (/// 이중 접두 없음)", () => {
    for (const rule of deny) expect(rule).toMatch(/^(Read|Edit)\(\/\/[^/]/);
  });

  it("C-3 denyWrite → Edit(//p)·Edit(//p/**)", () => {
    expect(deny).toContain("Edit(//proj/project.json)");
    expect(deny).toContain("Edit(//proj/project.json/**)");
  });

  it("C-4 denyRead → Read·Edit 쌍", () => {
    expect(deny).toEqual(
      expect.arrayContaining([
        "Read(//home/u/.ssh)",
        "Read(//home/u/.ssh/**)",
        "Edit(//home/u/.ssh)",
        "Edit(//home/u/.ssh/**)",
      ]),
    );
  });

  it("C-5 정확히 6규칙, 중복 0", () => {
    expect(deny).toHaveLength(6);
    expect(new Set(deny).size).toBe(6);
  });

  it("C-7 커널 filesystem 섹션은 단일 / 절대경로 그대로", () => {
    expect(settings.sandbox.filesystem.allowWrite).toEqual(["/proj"]);
    expect(settings.sandbox.filesystem.denyRead).toEqual(["/home/u/.ssh"]);
  });

  it("C-9 쓰기 carve-out은 Read 규칙을 만들지 않는다", () => {
    expect(deny.some((rule) => rule.startsWith("Read(//proj/project.json"))).toBe(false);
  });
});

/** 읽기 재허용·쓰기 carve-out 전달 (project-fs-boundary D-A3, 합격선 (c)). */
describe("claudeSandboxSettings — 봉인", () => {
  const H = "/home/u";
  const D = `${H}/.sponge`;
  const P = `${D}/projects/daily`;
  const sealed = {
    writePaths: [P],
    denyWritePaths: [`${P}/project.json`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, `${D}/skills`],
    denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };
  const settings = (spec = sealed): Record<string, any> => claudeSandboxSettings(spec, true);

  it("T-A16 filesystem에 allowRead·denyRead를 그대로 싣는다", () => {
    const fsSection = settings().sandbox.filesystem;
    expect(fsSection.allowRead).toEqual([P, `${D}/skills`]);
    expect(fsSection.denyRead).toContain(D);
  });

  it("T-A17 filesystem.denyWrite에 쓰기 carve-out을 싣는다", () => {
    expect(settings().sandbox.filesystem.denyWrite).toEqual([`${P}/project.json`]);
  });

  it("T-A18 재허용을 품은 deny(D)는 권한 규칙으로 내지 않는다 — 내면 집까지 막힌다", () => {
    const deny: string[] = settings().permissions.deny;
    expect(deny.filter((r) => r === `Read(/${D})` || r === `Read(/${D}/**)`)).toEqual([]);
    expect(deny.filter((r) => r === `Edit(/${D})` || r === `Edit(/${D}/**)`)).toEqual([]);
  });

  it("T-A19 자격증명 규칙은 `//` 접두로 남는다", () => {
    const deny: string[] = settings().permissions.deny;
    expect(deny).toContain(`Read(/${H}/.ssh/**)`);
    expect(deny.every((r) => /^(Read|Edit)\(\/\//.test(r))).toBe(true);
  });

  it("T-A20 재허용이 없는 deny는 권한 규칙으로 남는다", () => {
    const deny: string[] = settings({ ...sealed, denyReadPaths: [`${H}/.aws`], allowReadPaths: [] }).permissions.deny;
    expect(deny).toContain(`Read(/${H}/.aws/**)`);
  });
});

/** 스펙은 손으로 적지 않는다 — 실제 해석기가 낸 것이다. 해석기가 틀리면 여기서도 드러난다. */
describe("claudeSandboxSettings — 가이드 폴더 (PM-21)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());
  const settingsFor = (trust: InputTrust): Record<string, any> =>
    claudeSandboxSettings(f.boundary({ trust }).spec, true);

  it("PM-21 K2 소유자 세션의 스펙 — 가이드는 쓰기 거부 쪽에 있고 읽기를 막는 쪽에 없다", () => {
    const G = f.guideDir;
    const settings = settingsFor("live-owner");
    expect(settings.sandbox.filesystem.denyWrite).toContain(G);
    expect(settings.sandbox.filesystem.allowWrite).not.toContain(G);
    expect(settings.permissions.deny).toContain(`Edit(/${G}/**)`);
    expect(settings.sandbox.filesystem.denyRead).not.toContain(G);
    expect(settings.sandbox.filesystem.allowRead).toContain(G);
    expect((settings.permissions.deny as string[]).some((rule) => rule.startsWith("Read(") && rule.includes(G))).toBe(false);
  });

  it("PM-21 K3 제3자 세션의 스펙 — 가이드가 읽기를 여는 쪽에 없다", () => {
    const settings = settingsFor("third-party");
    expect(settings.sandbox.filesystem.allowRead).not.toContain(f.guideDir);
    expect(settings.sandbox.filesystem.denyWrite).toContain(f.guideDir);
  });
});

// 2026-10-13 — 본문을 객체 반환 함수로 옮겼다. 직렬화한 문자열은 키 순서까지 그대로여야 한다(이 JSON 이 격리 그 자체다).
describe("claudeSandboxSettings — 출력 고정", () => {
  const full = {
    writePaths: ["/proj", "/proj/out"],
    denyWritePaths: ["/proj/.sponge"],
    denyReadPaths: ["/home/u/.ssh", "/data"],
    allowReadPaths: ["/data/projects/p"],
    denyOutboundPorts: [3000], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };

  it("G1 기존 픽스처 × failIfUnavailable 의 문자열이 고치기 전과 글자까지 같다", () => {
    expect({
      specTrue: JSON.stringify(claudeSandboxSettings(spec, true)),
      specFalse: JSON.stringify(claudeSandboxSettings(spec, false)),
      fullTrue: JSON.stringify(claudeSandboxSettings(full, true)),
      fullFalse: JSON.stringify(claudeSandboxSettings(full, false)),
    }).toMatchInlineSnapshot(`
      {
        "fullFalse": "{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"failIfUnavailable":false,"filesystem":{"allowWrite":["/proj","/proj/out"],"denyWrite":["/proj/.sponge"],"denyRead":["/home/u/.ssh","/data"],"allowRead":["/data/projects/p"]},"network":{"deniedDomains":["127.0.0.1:3000","[::1]:3000"]}},"permissions":{"deny":["Read(//home/u/.ssh)","Read(//home/u/.ssh/**)","Edit(//home/u/.ssh)","Edit(//home/u/.ssh/**)","Edit(//proj/.sponge)","Edit(//proj/.sponge/**)"]}}",
        "fullTrue": "{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"failIfUnavailable":true,"filesystem":{"allowWrite":["/proj","/proj/out"],"denyWrite":["/proj/.sponge"],"denyRead":["/home/u/.ssh","/data"],"allowRead":["/data/projects/p"]},"network":{"deniedDomains":["127.0.0.1:3000","[::1]:3000"]}},"permissions":{"deny":["Read(//home/u/.ssh)","Read(//home/u/.ssh/**)","Edit(//home/u/.ssh)","Edit(//home/u/.ssh/**)","Edit(//proj/.sponge)","Edit(//proj/.sponge/**)"]}}",
        "specFalse": "{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"failIfUnavailable":false,"filesystem":{"allowWrite":["/proj"],"denyWrite":[],"denyRead":["/home/u/.ssh"],"allowRead":[]}},"permissions":{"deny":["Read(//home/u/.ssh)","Read(//home/u/.ssh/**)","Edit(//home/u/.ssh)","Edit(//home/u/.ssh/**)"]}}",
        "specTrue": "{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"failIfUnavailable":true,"filesystem":{"allowWrite":["/proj"],"denyWrite":[],"denyRead":["/home/u/.ssh"],"allowRead":[]}},"permissions":{"deny":["Read(//home/u/.ssh)","Read(//home/u/.ssh/**)","Edit(//home/u/.ssh)","Edit(//home/u/.ssh/**)"]}}",
      }
    `);
  });

  it("G3 이 모듈은 격리 키만 낸다 — language 를 모른다", () => {
    expect(Object.keys(claudeSandboxSettings(full, true)).sort()).toEqual(["permissions", "sandbox"]);
    expect(JSON.stringify(claudeSandboxSettings(full, true))).not.toContain("language");
  });

  it("G4 돌려준 객체를 호출자가 고쳐도 다음 호출의 출력은 그대로다", () => {
    const before = JSON.stringify(claudeSandboxSettings(full, true));
    const first = claudeSandboxSettings(full, true);
    first.permissions.deny.push("Read(//leak)");
    first.sandbox["enabled"] = false;
    expect(JSON.stringify(claudeSandboxSettings(full, true))).toBe(before);
  });
});

/** 공용 구역(명세 PM-18·PM-19) — claudecode 경유에서도 같은 경계가 나간다 (T-1). */
describe("claudeSandboxSettings — 공용 구역 (PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const settingsFor = (options: Parameters<SharedZoneFixture["boundary"]>[0]): Record<string, any> =>
    claudeSandboxSettings(f.boundary(options).spec, true);

  it("PM-18 PM-19 C-38 소유자 — 읽기 허용에 공용 구역, 쓰기 허용에 자기 공유 폴더만", () => {
    for (const trust of ["live-owner", "deferred-owner"] as const) {
      const fsSection = settingsFor({ trust }).sandbox.filesystem;
      expect(fsSection.allowRead, trust).toContain(f.sharedDir);
      expect(fsSection.allowWrite, trust).toContain(f.ownShared);
      expect(fsSection.allowWrite, trust).not.toContain(f.otherShared);
      expect(fsSection.allowWrite, trust).not.toContain(f.userSkillsDir);
      expect(fsSection.allowWrite, trust).not.toContain(f.sharedDir);
      expect(fsSection.denyRead, trust).toContain(f.dataDir);
    }
  });

  it("PM-18 PM-16 C-39 제3자 입력 세션 — 읽기 허용에 공용 구역이 없고 사용자 스킬은 있다. 쓰기 허용에 공용 구역 아래가 없다", () => {
    const fsSection = settingsFor({ trust: "third-party" }).sandbox.filesystem;
    expect(fsSection.allowRead).not.toContain(f.sharedDir);
    expect(fsSection.allowRead).toContain(f.userSkillsDir);
    expect((fsSection.allowWrite as string[]).filter((p) => p.startsWith(f.sharedDir))).toEqual([]);
  });

  it("PM-06 C-81 claudecode 설정에는 데이터 폴더 자신을 여는 것이 없다 — 커널의 stat 예외(D12)는 여기로 오지 않는다 (R-25)", () => {
    for (const options of [{}, { bypassOn: true }, { trust: "third-party" as const }]) {
      const raw = JSON.stringify(claudeSandboxSettings(f.boundary(options).spec, true));
      const fsSection = JSON.parse(raw).sandbox.filesystem;
      expect(fsSection.allowRead).not.toContain(f.dataDir);
      expect(fsSection.allowWrite).not.toContain(f.dataDir);
      expect(raw).not.toContain("metadata");
    }
  });

  it("C-38 재허용을 품은 데이터 폴더 거부는 여전히 권한 규칙으로 나가지 않는다 — 나가면 공용 구역까지 막힌다", () => {
    const deny: string[] = settingsFor({}).permissions.deny;
    expect(deny.filter((rule) => rule.includes(`(/${f.dataDir})`) || rule.includes(`(/${f.dataDir}/**)`))).toEqual([]);
  });
});

/** 셸 네트워크 축(PM-25) — claudecode 두 번째 줄에는 내지 않는다(run 20261017_cron-home-write D3 ③). */
describe("claudeSandboxSettings — 셸 네트워크 축 (PM-25)", () => {
  it("PM-25 CS-1 denyOutboundNetwork 가 true 여도 false 와 출력이 같다", () => {
    for (const ports of [[], [3000]]) {
      for (const fail of [true, false]) {
        const off = claudeSandboxSettings({ ...spec, denyOutboundPorts: ports, denyOutboundNetwork: false }, fail);
        const on = claudeSandboxSettings({ ...spec, denyOutboundPorts: ports, denyOutboundNetwork: true }, fail);
        expect(on).toEqual(off);
      }
    }
  });
});

describe("PM-25 KR-3 크론 spec → Claude Code 설정의 읽기 거부", () => {
  const cron = {
    writePaths: ["/d/projects/a"],
    denyWritePaths: ["/d/projects/a/memory.md", "/d/projects/a/todo.md", "/d/projects/a/memory"],
    denyReadPaths: ["/home/u/.ssh", "/d/projects/a/memory.md"],
    allowReadPaths: [],
    denyOutboundPorts: [],
    denyOutboundNetwork: true, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };
  it("denyRead 에 memory.md 가 들어가고 denyWrite 는 개인층 3경로 그대로다", () => {
    const parsed: Record<string, any> = claudeSandboxSettings(cron, true);
    expect(parsed.sandbox.filesystem.denyRead).toContain("/d/projects/a/memory.md");
    expect(parsed.sandbox.filesystem.denyWrite).toEqual(cron.denyWritePaths);
  });
  it("소유자 spec 은 denyRead 에 개인층이 없다", () => {
    const owner = { ...cron, denyWritePaths: [], denyReadPaths: ["/home/u/.ssh"] };
    const parsed: Record<string, any> = claudeSandboxSettings(owner, true);
    expect(parsed.sandbox.filesystem.denyRead).not.toContain("/d/projects/a/memory.md");
  });
});

// CK-02 (the conversion imports no fs/child_process/os) reads the source as text:
// test/tooling/adapters/providers/claudecode/sandbox-claude-settings.test.ts.

/**
 * T-176 F-1 — 다른 denyWrite 경로 안에 든 denyWrite 경로는 `filesystem.denyWrite` 와 그 `Edit(...)` 규칙 둘 다에서 뺀다.
 * Claude Code 의 Linux 샌드박스(bwrap)는 둘 다 읽기 전용 마운트로 걸고, 없는 경로는 이미 읽기 전용인 부모 안에 마운트 지점을
 * 만들지 못해 모든 Bash 가 깨졌다(2026-11-23 실측 — `filesystem.denyWrite` 에서만 뺀 설정도 같은 실패). 부모가 이미 막는다.
 */
describe("T-176 F-1 중첩 denyWrite 제거", () => {
  const base = { writePaths: ["/p"], denyWritePaths: [] as string[], denyReadPaths: [] as string[], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null };
  const out = (denyWritePaths: string[], denyReadPaths: string[] = []) => {
    const s: Record<string, any> = claudeSandboxSettings({ ...base, denyWritePaths, denyReadPaths }, true);
    return { denyWrite: s.sandbox.filesystem.denyWrite as string[], denyRead: s.sandbox.filesystem.denyRead as string[], rules: s.permissions.deny as string[] };
  };
  const editPair = (p: string) => [`Edit(/${p})`, `Edit(/${p}/**)`];
  /** `Edit(//x)` 규칙에서 꺼낸 경로들. */
  const editPaths = (rules: string[]) => rules.filter((r) => r.startsWith("Edit(") && !r.endsWith("/**)")).map((r) => r.slice("Edit(/".length, -1));
  const covered = (x: string, by: string[]) => by.some((q) => x === q || x.startsWith(`${q}/`));

  it("F1-1 예약 실행 모양 [skills, skills/.approved.json] → filesystem.denyWrite 는 [skills]", () => {
    expect(out(["/p/skills", "/p/skills/.approved.json"]).denyWrite).toEqual(["/p/skills"]);
  });

  it("F1-2 형제 접두어(/a/skills · /a/skills2)는 둘 다 남는다", () => {
    const o = out(["/a/skills", "/a/skills2"]);
    expect(o.denyWrite).toEqual(["/a/skills", "/a/skills2"]);
    for (const r of [...editPair("/a/skills"), ...editPair("/a/skills2")]) expect(o.rules).toContain(r);
  });

  it("F1-3 같은 경로 두 번이면 봉인이 사라지지 않는다 (철자만 다른 /a/x/ 도)", () => {
    for (const input of [["/a/x", "/a/x"], ["/a/x", "/a/x/"]]) {
      const o = out(input);
      expect(o.denyWrite.length).toBeGreaterThan(0);
      expect(o.denyWrite.every((p) => p.replace(/\/$/, "") === "/a/x")).toBe(true);
      for (const r of editPair("/a/x")) expect(o.rules).toContain(r);
    }
  });

  it("F1-4 3단 중첩은 순서와 무관하게 가장 바깥 하나만 남는다", () => {
    for (const input of [["/a", "/a/b", "/a/b/c"], ["/a/b/c", "/a", "/a/b"]]) {
      const o = out(input);
      expect(o.denyWrite).toEqual(["/a"]);
      expect(o.rules).toEqual(editPair("/a"));
    }
  });

  it("F1-5 안에 든 경로가 없으면 입력 순서·규칙 그대로", () => {
    const o = out(["/x", "/y"]);
    expect(o.denyWrite).toEqual(["/x", "/y"]);
    expect(o.rules).toEqual([...editPair("/x"), ...editPair("/y")]);
  });

  it("F1-6 빠진 경로의 Edit 규칙도 없다 — 부모의 Edit 쌍은 있다", () => {
    const o = out(["/p/skills", "/p/skills/.approved.json"]);
    for (const r of editPair("/p/skills")) expect(o.rules).toContain(r);
    for (const r of editPair("/p/skills/.approved.json")) expect(o.rules).not.toContain(r);
  });

  it("F1-7 denyRead 안에만 든 denyWrite 는 남는다 — 빼는 기준은 다른 denyWrite 뿐", () => {
    const o = out(["/d/sub"], ["/d"]);
    expect(o.denyWrite).toEqual(["/d/sub"]);
    for (const r of editPair("/d/sub")) expect(o.rules).toContain(r);
  });

  it("PM-04 F1-8 뺀 뒤에도 입력의 모든 denyWrite 경로가 남은 경로에 덮인다 (경계가 좁아지지 않는다)", () => {
    for (const input of [["/p/skills", "/p/skills/.approved.json"], ["/a/skills", "/a/skills2"], ["/a/b/c", "/a", "/a/b"]]) {
      const o = out(input);
      const ruled = editPaths(o.rules);
      for (const x of input) {
        expect(covered(x, o.denyWrite)).toBe(true);
        expect(ruled.some((q) => covered(x, [q]) && o.rules.includes(`Edit(/${q}/**)`))).toBe(true);
      }
    }
  });

  it("F1-9 빠지는 경로가 denyRead 에도 있으면 denyRead 쪽 Read·Edit 쌍은 그대로다", () => {
    const o = out(["/p/skills", "/p/skills/memory.md"], ["/p/skills/memory.md"]);
    expect(o.denyWrite).toEqual(["/p/skills"]);
    expect(o.denyRead).toContain("/p/skills/memory.md");
    for (const r of ["Read(//p/skills/memory.md)", "Read(//p/skills/memory.md/**)", ...editPair("/p/skills/memory.md")]) expect(o.rules).toContain(r);
  });
});
