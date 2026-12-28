/**
 * 샌드박스 프로파일의 **규칙 줄**은 주석을 고쳐도 바이트까지 그대로다 (2026-10-13, design §5 SB-1~SB-3).
 *
 * 프로파일은 커널이 집행하는 보안 경계다. 주석(`;` 로 시작하는 줄)을 영어로 고정하면서 규칙 줄이나 줄의 순서가
 * 한 글자라도 바뀌면 경계가 달라진다 — 그래서 주석을 뺀 줄을 고정값과 견준다.
 *
 * `test/fixtures/sandbox-profile-rules.json` 은 주석을 고치기 **전** 코드(`main` `5f7b0e92`)의 출력에서 떴다
 * (`SPONGE_WRITE_SANDBOX_BASELINE=1` 로 이 파일을 한 번 돌려 쓴다). 그 코드에서 SB-1·SB-2 가 통과하는 것을 확인한 뒤
 * 주석을 고쳤다. 픽스처는 손으로 고치지 않는다 — 규칙을 의도해서 바꿀 때만 같은 방법으로 다시 뜬다.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";

type Spec = Parameters<typeof buildSeatbeltProfile>[0];

const BYPASS: NonNullable<Spec["broadWrite"]> = {
  denyWrite: ["/Users/u/Library/LaunchAgents", "/etc"],
  denyWriteSegments: [
    { segment: ".git/hooks", kind: "dir" },
    { segment: ".zshrc", kind: "file" },
  ],
};
/** The critical path roots a bypass spec carries beside `broadWrite` (`SandboxSpec.denyUnlinkRoots`). */
const BYPASS_ROOTS = ["/", "/Users/u"];

/** 주석이 나오는 여덟 자리를 전부 지나는 옵션 조합(여덟째는 T-1109 bypass 의 봉인 조상 고정 — `bypass` 조합의 `/home/u`). */
const SPECS: Record<string, Spec> = {
  basic: { writePaths: ["/proj", "/tmp/shell"], denyWritePaths: [], denyReadPaths: ["/home/u/.ssh", "/home/u/.aws"], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null },
  noWritePaths: { writePaths: [], denyWritePaths: [], denyReadPaths: [], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null },
  carveOut: { writePaths: ["/proj"], denyWritePaths: ["/proj/skills", "/proj/.claude"], denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null },
  readReallow: { writePaths: ["/proj"], denyWritePaths: [], denyReadPaths: ["/home/u/.sponge", "/home/u/.ssh"], allowReadPaths: ["/home/u/.sponge/projects/daily", "/opt/sponge/app/docs"], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null },
  outboundPort: { writePaths: ["/proj"], denyWritePaths: [], denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [], denyOutboundPorts: [4317], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null },
  bypass: { writePaths: ["/proj"], denyWritePaths: ["/opt/sponge/app/docs"], denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [], denyOutboundPorts: [4317], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: BYPASS_ROOTS, broadWrite: BYPASS, narrowRead: null },
  quoting: { writePaths: ['/pro"j', "/back\\slash"], denyWritePaths: [], denyReadPaths: ['/se"cret'], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null },
};

interface Shape {
  /** 주석(`;` 로 시작하는 줄)을 뺀 줄 — 줄바꿈으로 이어 붙인 것. */
  readonly rules: string;
  readonly lineCount: number;
  /** 주석 줄과 빈 줄의 0부터 센 줄 번호. */
  readonly commentLines: number[];
  readonly blankLines: number[];
}

function shapeOf(profile: string): Shape {
  const lines = profile.split("\n");
  const numbers = (pick: (line: string) => boolean): number[] => lines.flatMap((line, index) => (pick(line) ? [index] : []));
  return {
    rules: lines.filter((line) => !line.startsWith(";")).join("\n"),
    lineCount: lines.length,
    commentLines: numbers((line) => line.startsWith(";")),
    blankLines: numbers((line) => line === ""),
  };
}

const FIXTURE = fileURLToPath(new URL("../../fixtures/sandbox-profile-rules.json", import.meta.url));
if (process.env["SPONGE_WRITE_SANDBOX_BASELINE"] === "1") {
  const shapes = Object.fromEntries(Object.entries(SPECS).map(([name, spec]) => [name, shapeOf(buildSeatbeltProfile(spec))]));
  fs.writeFileSync(FIXTURE, `${JSON.stringify(shapes, null, 2)}\n`);
}
const baseline = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, Shape>;

describe("샌드박스 프로파일 — 규칙 줄은 고정값과 같다", () => {
  it("고정값이 옵션 조합 전부를 담고, 조합들이 주석의 열 자리를 다 지난다", () => {
    expect(Object.keys(baseline).sort()).toEqual(Object.keys(SPECS).sort());
    const comments = new Set(Object.values(SPECS).flatMap((spec) => buildSeatbeltProfile(spec).split("\n").filter((line) => line.startsWith(";"))));
    // 2026-11-09 T-1167: 이전 기대값은 8 — 모든 프로필에 키체인 주석 한 줄이 더해졌다.
    // 2026-12-27 T-2360: 이전 기대값은 9 — 네트워크가 있는 모든 프로필에 unix 소켓 주석 한 줄이 더해졌다.
    expect(comments.size).toBe(10);
  });

  it.each(Object.keys(SPECS))("SB-1 %s — 주석을 뺀 줄이 바이트까지 같다", (name) => {
    expect(shapeOf(buildSeatbeltProfile(SPECS[name]!)).rules).toBe(baseline[name]!.rules);
  });
});

describe("샌드박스 프로파일 — 셸 네트워크 축은 게이트웨이 포트 규칙을 대신하지 않는다 (PM-25)", () => {
  it.each([true, false])("PM-25 SP-3 denyOutboundNetwork=%s 에서도 게이트웨이 포트 deny 줄이 있다", (denyOutboundNetwork) => {
    const profile = buildSeatbeltProfile({
      writePaths: ["/proj"],
      denyWritePaths: [],
      denyReadPaths: [],
      allowReadPaths: [],
      denyOutboundPorts: [4317],
      denyOutboundNetwork,
      denyUnlinkPaths: [], denyUnlinkRoots: [],
      broadWrite: null, narrowRead: null,
    });
    expect(profile).toContain('(deny network-outbound (remote tcp "localhost:4317"))');
    expect(profile.includes("(deny network-outbound (remote ip))")).toBe(denyOutboundNetwork);
  });
});

describe("PM-25 KR-1 memory.md 읽기 거부는 프로젝트 폴더 재허용보다 뒤에 온다", () => {
  it("깊은 deny 가 얕은 allow 뒤 (마지막 규칙 승)", () => {
    const profile = buildSeatbeltProfile({
      writePaths: ["/d/projects/a"],
      denyWritePaths: [],
      denyReadPaths: ["/d", "/d/projects/a/memory.md"],
      allowReadPaths: ["/d/projects/a"],
      denyOutboundPorts: [],
      denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
      broadWrite: null, narrowRead: null,
    });
    const lines = profile.split("\n");
    const allow = lines.findIndex((l) => l === '(allow file-read* (subpath "/d/projects/a"))');
    const deny = lines.findIndex((l) => l === '(deny file-read* (subpath "/d/projects/a/memory.md"))');
    expect(allow).toBeGreaterThan(-1);
    expect(deny).toBeGreaterThan(allow);
  });
});

describe("T-1109 G-P2 bypass 프로필은 봉인 경로의 조상을 지우기·옮기기 금지로 고정한다 (PM-06·PM-14)", () => {
  const base: Spec = {
    writePaths: ["/proj"],
    denyWritePaths: [],
    denyReadPaths: ["/Users/u/.ssh", "/Users/u/work/deep/secret"],
    allowReadPaths: [],
    denyOutboundPorts: [],
    denyOutboundNetwork: false,
    denyUnlinkPaths: [],
    denyUnlinkRoots: ["/", "/Users/u"],
    broadWrite: { denyWrite: [], denyWriteSegments: [] }, narrowRead: null,
  };
  const pinLines = (spec: Spec): string[] =>
    buildSeatbeltProfile(spec)
      .split("\n")
      .filter((line) => line.startsWith("(deny file-write-unlink (literal") && !line.includes("regex"));

  it("T-1109 G-P2a 조상만 고정한다 — 루트·홈 직계는 denyUnlinkRoots 가 이미 막아 빠지고, 형제·자식은 없다", () => {
    expect(pinLines(base)).toEqual(['(deny file-write-unlink (literal "/Users/u/work/deep"))']);
  });

  it("T-1109 G-P2b 조상이 모두 이미 고정된 봉인뿐이면 새 줄이 없다", () => {
    expect(pinLines({ ...base, denyReadPaths: ["/Users/u/.ssh", "/Users/u/.config/gh"] })).toEqual([]);
    expect(pinLines({ ...base, denyReadPaths: [] })).toEqual([]);
  });

  it("T-1109 G-P2c 일반 프로필(broadWrite 없음)에는 새 줄이 없다", () => {
    expect(pinLines({ ...base, broadWrite: null, narrowRead: null })).toEqual([]);
  });
});

describe("T-1753 핵심 경로 고정(5a)은 모든 세션의 프로필에 있다 (PM-14 의 같은 규칙)", () => {
  const ordinary: Spec = {
    writePaths: ["/proj", "/Users/u/Documents"],
    denyWritePaths: [],
    denyReadPaths: ["/Users/u/.ssh", "/Users/u/work/deep/secret"],
    allowReadPaths: [],
    denyOutboundPorts: [],
    denyOutboundNetwork: false,
    denyUnlinkPaths: [],
    denyUnlinkRoots: ["/", "/Users/u"],
    broadWrite: null,
    narrowRead: null,
  };
  const criticalLines = (spec: Spec): string[] =>
    buildSeatbeltProfile(spec)
      .split("\n")
      .filter((line) => line.startsWith("(deny file-write-unlink") && line.includes("regex"));

  it("T-1753 CR-P1 일반 세션 프로필에 뿌리 literal 과 직계 regex 가 있는 5a 줄이 있다", () => {
    const lines = criticalLines(ordinary);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    for (const part of ['(literal "/")', '(literal "/Users/u")', '(regex #"^/[^/]+$")', '(regex #"^/Users/u/[^/]+$")']) {
      expect(line).toContain(part);
    }
  });

  it("T-1753 CR-P2 축이 비면 5a 줄이 없다", () => {
    expect(criticalLines({ ...ordinary, denyUnlinkRoots: [] })).toEqual([]);
    expect(buildSeatbeltProfile({ ...ordinary, denyUnlinkRoots: [] })).not.toContain("file-write-unlink");
  });

  it("PM-14 CR-P3 bypass 와 일반 세션의 5a 줄은 같은 글이다", () => {
    const bypass: Spec = { ...ordinary, broadWrite: { denyWrite: [], denyWriteSegments: [] } };
    expect(criticalLines(bypass)).toEqual(criticalLines(ordinary));
    expect(criticalLines(bypass)).toHaveLength(1);
  });

  it("T-1753 CR-P4 일반 세션에는 봉인 조상 고정(5c)이 없다 — 깊은 봉인이 있어도", () => {
    const literalOnly = buildSeatbeltProfile(ordinary)
      .split("\n")
      .filter((line) => line.startsWith("(deny file-write-unlink (literal") && !line.includes("regex"));
    expect(literalOnly).toEqual([]);
  });
});
