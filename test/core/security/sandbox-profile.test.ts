import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";
import { KEYCHAIN_MACH_SERVICES } from "../../../src/core/security/sandbox-defaults.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../helpers/guide-boundary-fixture.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";

const spec = {
  writePaths: ["/proj", "/tmp/shell"],
  denyWritePaths: [],
  denyReadPaths: ["/home/u/.ssh", "/home/u/.aws"], allowReadPaths: [],
  denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
  broadWrite: null, narrowRead: null,
};

describe("buildSeatbeltProfile", () => {
  // SBPL은 후행 규칙이 우선한다. 순서가 뒤집혀도 문법 오류가 나지 않아
  // 프로파일이 조용히 무력화되므로 순서 자체를 고정한다.
  it("규칙 순서를 스냅샷으로 고정한다", () => {
    expect(buildSeatbeltProfile(spec)).toMatchInlineSnapshot(`
      "(version 1)
      (allow default)

      ; write: allowlist — deny everything, then re-allow only the listed paths
      (deny file-write*)
      (allow file-write* (subpath "/proj"))
      (allow file-write* (subpath "/tmp/shell"))
      (allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (regex #"^/dev/fd/[0-9]+$"))

      ; read: deny-list — only the listed paths are denied
      (deny file-read* (subpath "/home/u/.ssh"))
      (deny file-read* (subpath "/home/u/.aws"))

      ; network: open — but unix sockets reach programs outside the sandbox, so only the DNS resolver's is left open
      (deny network-outbound (remote unix-socket))
      (allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))

      ; keychain: the daemon serves items outside the sandbox — closed in every shell (the files are sealed already)
      (deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))"
    `);
  });

  it("전면 쓰기 거부가 허용 규칙보다 앞선다", () => {
    const profile = buildSeatbeltProfile(spec);
    const denyAll = profile.indexOf("(deny file-write*)");
    const allowFirst = profile.indexOf('(allow file-write* (subpath "/proj"))');
    expect(denyAll).toBeGreaterThan(-1);
    expect(allowFirst).toBeGreaterThan(denyAll);
  });

  it("writePaths가 비면 쓰기가 전면 거부된다 (fail-closed)", () => {
    const profile = buildSeatbeltProfile({ writePaths: [], denyWritePaths: [], denyReadPaths: [], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
    expect(profile).toContain("(deny file-write*)");
    expect(profile).not.toContain("(allow file-write* (subpath");
  });

  it("denyReadPaths가 비면 읽기 거부 규칙을 내지 않는다", () => {
    const profile = buildSeatbeltProfile({ writePaths: ["/p"], denyWritePaths: [], denyReadPaths: [], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
    expect(profile).not.toContain("deny file-read*");
  });

  // 이스케이프가 없으면 프로파일 문법이 깨져 sandbox-exec가 통째로 거부한다.
  it('경로의 따옴표와 역슬래시를 이스케이프한다', () => {
    const profile = buildSeatbeltProfile({
      writePaths: ['/weird/pa"th', "/back\\slash"],
      denyWritePaths: [],
      denyReadPaths: [], allowReadPaths: [],
      denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
      broadWrite: null, narrowRead: null,
    });
    expect(profile).toContain('(subpath "/weird/pa\\"th")');
    expect(profile).toContain('(subpath "/back\\\\slash")');
  });

  it("장치 노드 쓰기를 항상 허용한다 (리다이렉션 동작 보장)", () => {
    const profile = buildSeatbeltProfile(spec);
    for (const node of ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]) {
      expect(profile).toContain(`(literal "${node}")`);
    }
  });

  it("T-1048 자기 fd(/dev/fd/<숫자>) 쓰기를 허용하되 /dev/fd 폴더 자체는 열지 않는다", () => {
    const profile = buildSeatbeltProfile(spec);
    expect(profile).toContain('(regex #"^/dev/fd/[0-9]+$")');
    expect(profile).not.toContain('(subpath "/dev/fd")');
    expect(profile).not.toContain('(literal "/dev/fd")');
  });

  it("(version 1)로 시작한다", () => {
    expect(buildSeatbeltProfile(spec).startsWith("(version 1)\n")).toBe(true);
  });

  // 2026-12-27 T-2360: 이전 기대값은 "network-outbound 가 없다" — 모든 셸에 unix 소켓 줄이 생겼다.
  it("PM-06 denyOutboundPort가 null이면 TCP 포트 규칙을 한 줄도 내지 않는다", () => {
    expect(buildSeatbeltProfile(spec)).not.toContain("remote tcp");
  });

  // SBPL의 remote tcp 호스트는 리터럴 IP를 거부한다(macOS 실측) — `localhost` 토큰만 쓴다.
  // 이 토큰 하나가 IPv4(127.0.0.1)·IPv6(::1) loopback을 숫자 주소로 접속해도 둘 다 막는다.
  it("PM-06 denyOutboundPort가 설정되면 게이트웨이 포트의 localhost 아웃바운드를 막는다", () => {
    const profile = buildSeatbeltProfile({ ...spec, denyOutboundPorts: [4317], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
    expect(profile).toContain('(deny network-outbound (remote tcp "localhost:4317"))');
  });

  it("PM-27 R-2 조종 포트가 있으면 포트마다 localhost 아웃바운드 규칙이 한 줄씩 — 게이트웨이 블록은 그대로", () => {
    const base = { ...spec, denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null };
    const gatewayOnly = buildSeatbeltProfile({ ...base, denyOutboundPorts: [4317] });
    const withControl = buildSeatbeltProfile({ ...base, denyOutboundPorts: [4317, 51001, 51002, 51003, 51004] });
    const rules = withControl.split("\n").filter((line) => line.startsWith("(deny network-outbound (remote tcp"));
    expect(rules).toEqual([4317, 51001, 51002, 51003, 51004].map((p) => `(deny network-outbound (remote tcp "localhost:${p}"))`));
    // 조종 포트 블록(빈 줄 + 주석 + 규칙 넷)을 빼면 게이트웨이 포트만일 때의 출력과 바이트 단위로 같다.
    const lines = withControl.split("\n");
    const at = lines.findIndex((line) => line.includes("browser control ports"));
    expect(at).toBeGreaterThan(0);
    expect([...lines.slice(0, at - 1), ...lines.slice(at + 5)].join("\n")).toBe(gatewayOnly);
    expect(gatewayOnly).not.toContain("browser control ports");
  });

  it("PM-14 T-2361 Gateway 뒤의 포트 묶음은 설명 한 줄이 MCP 서버와 조종 포트를 함께 적고, Gateway 만이면 없다", () => {
    const base = { ...spec, denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null };
    const lines = buildSeatbeltProfile({ ...base, denyOutboundPorts: [4317, 4318, 51001] }).split("\n");
    expect(lines.filter((line) => line.startsWith("(deny network-outbound (remote tcp"))).toEqual(
      [4317, 4318, 51001].map((p) => `(deny network-outbound (remote tcp "localhost:${p}"))`),
    );
    const named = lines.filter((line) => line.includes("MCP server") || line.includes("browser control ports"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain("MCP server");
    expect(named[0]).toContain("browser control ports");
    expect(buildSeatbeltProfile({ ...base, denyOutboundPorts: [4317] })).not.toContain("MCP server");
  });
});

/**
 * 쓰기 carve-out 블록 (2026-09-18).
 *
 * SBPL은 후행 우선이라 carve-out이 write-allow **앞**에 오면 allowlist가 그것을 되살려
 * 조용히 무력화된다 — 문법 오류가 없어 런타임에서도 드러나지 않는다. 위치를 단언한다.
 */
describe("buildSeatbeltProfile — 쓰기 carve-out", () => {
  const carved = {
    writePaths: ["/proj"],
    denyWritePaths: ["/proj/memory.md", "/proj/memory"],
    denyReadPaths: ["/home/u/.ssh"], allowReadPaths: [],
    denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null, narrowRead: null,
  };

  it("carve-out 규칙이 모든 쓰기 허용 규칙보다 뒤에 온다", () => {
    const profile = buildSeatbeltProfile(carved);
    const lastAllow = Math.max(
      profile.indexOf('(allow file-write* (subpath "/proj"))'),
      profile.indexOf('(allow file-write* (literal "/dev/null")'),
    );
    const firstCarve = profile.indexOf('(deny file-write* (subpath "/proj/memory.md"))');
    expect(firstCarve).toBeGreaterThan(-1);
    expect(firstCarve).toBeGreaterThan(lastAllow);
  });

  it("carve-out 규칙이 읽기 거부 블록보다 앞에 온다 — 쓰기 블록의 마지막이다", () => {
    const profile = buildSeatbeltProfile(carved);
    expect(profile.indexOf('(deny file-write* (subpath "/proj/memory"))')).toBeLessThan(
      profile.indexOf('(deny file-read* (subpath "/home/u/.ssh"))'),
    );
  });

  /**
   * carve-out이 없는 세션(= `live-owner`)의 프로파일이 **바이트 단위로** 이전과 같아야
   * 위 인라인 스냅샷이 무회귀의 증거가 된다.
   */
  it("denyWritePaths가 비면 carve-out 블록을 한 줄도 내지 않는다", () => {
    const profile = buildSeatbeltProfile({
      writePaths: ["/p"],
      denyWritePaths: [],
      denyReadPaths: [], allowReadPaths: [],
      denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
      broadWrite: null, narrowRead: null,
    });
    expect(profile).not.toContain("carve-out");
    expect(profile).not.toContain("(deny file-write* (subpath");
  });
});

/** 읽기 재허용 — 깊이 오름차순, 동률은 allow 뒤 deny (project-fs-boundary D-A3, 합격선 (b)). */
describe("buildSeatbeltProfile — 읽기 재허용 순서", () => {
  const D = "/home/u/.sponge";
  const P = `${D}/projects/daily`;
  const readLines = (profile: string) => profile.split("\n").filter((l) => l.includes("file-read*"));

  it("T-A10 깊이 오름차순으로 낸다 — 봉인 deny가 재허용보다 앞", () => {
    const profile = buildSeatbeltProfile({
      writePaths: [P],
      denyWritePaths: [],
      denyReadPaths: [D, "/home/u/.ssh", `${P}/secret`],
      allowReadPaths: [P, `${D}/skills`],
      denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
      broadWrite: null, narrowRead: null,
    });
    expect(readLines(profile)).toEqual([
      '(deny file-read* (subpath "/home/u/.sponge"))',
      '(deny file-read* (subpath "/home/u/.ssh"))',
      '(allow file-read* (subpath "/home/u/.sponge/skills"))',
      '(allow file-read* (subpath "/home/u/.sponge/projects/daily"))',
      '(deny file-read* (subpath "/home/u/.sponge/projects/daily/secret"))',
    ]);
  });

  it("T-A11 같은 깊이는 allow 다음 deny — 후행 우선이라 deny가 이긴다", () => {
    const lines = readLines(
      buildSeatbeltProfile({ writePaths: ["/w"], denyWritePaths: [], denyReadPaths: ["/x"], allowReadPaths: ["/x"], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null }),
    );
    expect(lines).toEqual(['(allow file-read* (subpath "/x"))', '(deny file-read* (subpath "/x"))']);
  });

  it("T-A12 깊이가 다른 규칙의 순서는 입력 순서와 무관하다", () => {
    const a = buildSeatbeltProfile({ writePaths: [P], denyWritePaths: [], denyReadPaths: [D, "/a"], allowReadPaths: [P], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
    const b = buildSeatbeltProfile({ writePaths: [P], denyWritePaths: [], denyReadPaths: ["/a", D], allowReadPaths: [P], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
    expect(readLines(a).at(-1)).toBe(readLines(b).at(-1));
    expect(readLines(a).at(-1)).toContain("allow");
  });

  it("재허용이 없으면 예전 출력과 같다 (스냅샷 무회귀)", () => {
    const profile = buildSeatbeltProfile({ writePaths: ["/w"], denyWritePaths: [], denyReadPaths: ["/a"], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
    expect(profile).not.toContain("재허용");
    expect(readLines(profile)).toEqual(['(deny file-read* (subpath "/a"))']);
  });
});

/** 스펙은 손으로 적지 않는다 — 실제 해석기가 bypass 세션에 낸 것이다. */
describe("buildSeatbeltProfile — 가이드 폴더 (PM-21)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  it("PM-21 PM-14 K1 bypass 프로파일 — 가이드 쓰기 deny가 전면 쓰기 허용보다 뒤에 온다", () => {
    const G = f.guideDir;
    const spec = f.boundary({ bypassOn: true }).spec;
    expect(spec.broadWrite).not.toBeNull();
    const profile = buildSeatbeltProfile(spec);
    const broadAllow = profile.indexOf('(allow file-write* (subpath "/"))');
    const guideDeny = profile.indexOf(`(deny file-write* (subpath "${G}"))`);
    expect(broadAllow).toBeGreaterThan(-1);
    expect(guideDeny).toBeGreaterThan(broadAllow);
    // 후행 우선 — 가이드 deny 뒤에 그것을 다시 여는 쓰기 허용이 없다.
    expect(profile.slice(guideDeny)).not.toMatch(/\(allow file-write\* \(subpath/);
    // 읽기를 막는 줄은 없다.
    expect(profile).not.toContain(`(deny file-read* (subpath "${G}"))`);
  });
});

/** 공용 구역(명세 PM-18·PM-19) — 해석기가 낸 스펙의 커널 프로파일. 후행 규칙이 이기므로 순서를 본다. */
describe("buildSeatbeltProfile — 공용 구역 (PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  /** 공용 구역 아래를 여는 쓰기 허용 줄. */
  const zoneWriteAllows = (profile: string): string[] =>
    profile.split("\n").filter((line) => line.startsWith("(allow file-write* (subpath") && line.includes(`"${f.sharedDir}`));

  it("PM-18 PM-19 C-34 소유자 프로파일 — 공용 구역 읽기 허용이 데이터 폴더 읽기 거부 뒤에 오고, 쓰기 허용은 자기 공유 폴더뿐이다", () => {
    const profile = buildSeatbeltProfile(f.boundary().spec);
    const sealDeny = profile.indexOf(`(deny file-read* (subpath "${f.dataDir}"))`);
    const zoneAllow = profile.indexOf(`(allow file-read* (subpath "${f.sharedDir}"))`);
    expect(sealDeny).toBeGreaterThan(-1);
    expect(zoneAllow).toBeGreaterThan(sealDeny);
    // 그 뒤에 공용 구역을 다시 닫는 읽기 거부가 없다.
    expect(profile.slice(zoneAllow)).not.toContain(`(deny file-read* (subpath "${f.sharedDir}`);
    expect(zoneWriteAllows(profile)).toEqual([`(allow file-write* (subpath "${f.ownShared}"))`]);
    // 해석기가 낸 실제 스펙에서도 데이터 폴더와 projects/ 자신의 stat 한 줄이 나간다 (C-75, T-1168)
    expect(profile.split("\n").filter((line) => line.includes("file-read-metadata"))).toEqual([
      `(allow file-read-metadata (literal "${f.dataDir}") (literal "${f.dataDir}/projects"))`,
    ]);
  });

  it("PM-18 C-34 제3자 입력 세션의 프로파일 — 공용 구역 읽기 허용이 없고 사용자 스킬 허용만 있다", () => {
    const profile = buildSeatbeltProfile(f.boundary({ trust: "third-party" }).spec);
    expect(profile).not.toContain(`(allow file-read* (subpath "${f.sharedDir}"))`);
    expect(profile).toContain(`(allow file-read* (subpath "${f.userSkillsDir}"))`);
    expect(zoneWriteAllows(profile)).toEqual([]);
  });

  it("PM-19 PM-14 C-35 bypass 프로파일 — 공용 구역 아래 쓰기 허용은 자기 공유 폴더 하나이고, 데이터 폴더 거부가 전면 허용 뒤에 다시 온다 (R-8)", () => {
    const spec = f.boundary({ bypassOn: true }).spec;
    expect(spec.broadWrite).not.toBeNull();
    const profile = buildSeatbeltProfile(spec);
    const broadAllow = profile.indexOf('(allow file-write* (subpath "/"))');
    const sealDeny = profile.indexOf(`(deny file-write* (subpath "${f.dataDir}"))`);
    const ownAllow = profile.indexOf(`(allow file-write* (subpath "${f.ownShared}"))`);
    expect(broadAllow).toBeGreaterThan(-1);
    expect(sealDeny).toBeGreaterThan(broadAllow);
    expect(ownAllow).toBeGreaterThan(sealDeny);
    expect(zoneWriteAllows(profile)).toEqual([`(allow file-write* (subpath "${f.ownShared}"))`]);
  });
});

/**
 * 봉인 루트 자신의 `stat`(run `20261013_agent-harness-5-shared-zone` D12) — 쓰기 루트를 품은 읽기 거부 루트와 그 사이 폴더(T-1168)
 * **자신**의 메타데이터 읽기 한 줄. 없으면 `mkdir -p <절대경로>`가 데이터 폴더 칸에서 죽는다(PM-19).
 * 실제 커널에서 무엇이 열리고 무엇이 닫혀 있는지는 `grant-kernel.test.ts`가 본다.
 */
describe("buildSeatbeltProfile — 봉인 루트 자신의 stat (PM-19·PM-06)", () => {
  const D = "/h/.sponge";
  const H = "/h";
  const base = { denyWritePaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null } as const;
  const owner = {
    ...base,
    writePaths: [`${D}/projects/daily`, `${D}/shared/daily`],
    denyReadPaths: [D],
    allowReadPaths: [`${D}/projects/daily`, `${D}/shared`, `${D}/shared/skills`],
  };
  const metadataLines = (profile: string): string[] => profile.split("\n").filter((line) => line.includes("file-read-metadata"));

  it("PM-06 C-75 메타데이터 줄은 정확히 한 줄이고 literal로 데이터 폴더와 projects/ 만 가리킨다 (R-21·T-1168)", () => {
    const profile = buildSeatbeltProfile(owner);
    expect(metadataLines(profile)).toEqual([`(allow file-read-metadata (literal "${D}") (literal "${D}/projects"))`]);
    // 데이터 폴더를 통째로 다시 여는 줄은 없다
    expect(profile).not.toContain(`(allow file-read* (subpath "${D}"))`);
    expect(profile).not.toMatch(/file-read-metadata \((subpath|regex|prefix)/);
    expect(profile).not.toContain("file-read-data");
  });

  it("PM-19 C-76 그 줄은 모든 읽기 거부·재허용 줄보다 뒤다 — 의미가 아니라 읽기 위한 고정 위치다(메타 허용은 순서와 무관하게 이긴다, T-1162 실측) (R-22)", () => {
    const lines = buildSeatbeltProfile(owner).split("\n");
    const at = lines.findIndex((line) => line.includes("file-read-metadata"));
    const lastRead = lines.reduce((last, line, index) => (/^\((allow|deny) file-read\* /.test(line) ? index : last), -1);
    expect(lastRead).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(lastRead);
    // 파일 규칙 전체의 마지막이기도 하다
    expect(lines.slice(at + 1).filter((line) => /file-(read|write)/.test(line))).toEqual([]);
  });

  it("C-76 네트워크 블록이 있으면 그 앞이다", () => {
    const lines = buildSeatbeltProfile({ ...owner, denyOutboundPorts: [4317], denyOutboundNetwork: false }).split("\n");
    const at = lines.findIndex((line) => line.includes("file-read-metadata"));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(lines.findIndex((line) => line.includes("network-outbound")));
  });

  it("PM-06 C-77 쓰기 루트를 품지 않은 거부 루트(자격증명)에는 줄이 나가지 않는다 (R-23)", () => {
    const profile = buildSeatbeltProfile({
      ...owner,
      writePaths: [...owner.writePaths, "/tmp/w"],
      denyReadPaths: [D, `${H}/.ssh`, `${H}/.aws`],
    });
    expect(metadataLines(profile)).toEqual([`(allow file-read-metadata (literal "${D}") (literal "${D}/projects"))`]);
    expect(metadataLines(profile).join("\n")).not.toMatch(/\.ssh|\.aws/);
  });

  it("C-78 그런 루트가 없는 스펙에는 한 줄도 나가지 않는다 — 예전 출력 그대로 (R-24)", () => {
    const cases = [
      { ...owner, writePaths: ["/tmp/w"] },
      { ...owner, writePaths: [] },
      { ...owner, denyReadPaths: [], allowReadPaths: [] },
    ];
    for (const spec of cases) expect(buildSeatbeltProfile(spec), JSON.stringify(spec.writePaths)).not.toContain("file-read-metadata");
  });

  it("C-75 제3자 입력 세션의 스펙에도 같은 한 줄이다 — 규칙은 신뢰를 모르고 축만 본다", () => {
    const third = { ...owner, writePaths: [`${D}/projects/daily`], allowReadPaths: [`${D}/projects/daily`, `${D}/shared/skills`] };
    expect(metadataLines(buildSeatbeltProfile(third))).toEqual([`(allow file-read-metadata (literal "${D}") (literal "${D}/projects"))`]);
  });

  it("PM-14 C-83 bypass 프로파일에도 정확히 한 줄이고, 데이터 폴더를 다시 막는 줄보다 뒤다 (T-7)", () => {
    const bypass = {
      ...owner,
      denyUnlinkRoots: ["/", H],
      broadWrite: { denyWrite: [`${H}/.zshrc`], denyWriteSegments: [] },
    };
    const profile = buildSeatbeltProfile(bypass);
    expect(metadataLines(profile)).toEqual([`(allow file-read-metadata (literal "${D}") (literal "${D}/projects"))`]);
    const at = profile.indexOf("file-read-metadata");
    expect(at).toBeGreaterThan(profile.indexOf(`(deny file-write* (subpath "${D}"))`));
    expect(at).toBeGreaterThan(profile.lastIndexOf(`(deny file-read* (subpath "${D}"))`));
    // bypass가 범위를 넓히지 않는다 — bypass 아닌 프로파일의 줄과 글자까지 같다
    expect(metadataLines(profile)).toEqual(metadataLines(buildSeatbeltProfile(owner)));
  });

  it("C-84 '품고 있는'의 경계 — 같은 경로·안쪽의 거부 루트·접두사만 같은 형제에는 나가지 않는다 (T-8)", () => {
    const spec = (denyReadPaths: string[], writePaths: string[]) => ({ ...base, denyReadPaths, writePaths, allowReadPaths: [] });
    // ① 거부 루트 = 쓰기 루트 ② 쓰기 루트 안의 거부 루트 ③ 접두사 형제
    expect(metadataLines(buildSeatbeltProfile(spec(["/w"], ["/w"])))).toEqual([]);
    expect(metadataLines(buildSeatbeltProfile(spec(["/w/secret"], ["/w"])))).toEqual([]);
    expect(metadataLines(buildSeatbeltProfile(spec(["/a/data"], ["/a/data-x/w"])))).toEqual([]);
  });

  it("C-84 한 거부 루트 아래 쓰기 루트가 여럿이어도 한 번만 나가고, 입력 순서를 뒤섞어도 출력이 글자까지 같다 (T-8)", () => {
    const a = buildSeatbeltProfile({ ...base, denyReadPaths: ["/a", "/b"], writePaths: ["/a/x", "/a/y", "/b/z"], allowReadPaths: [] });
    expect(metadataLines(a)).toEqual(['(allow file-read-metadata (literal "/a") (literal "/b"))']);
    const shuffled = buildSeatbeltProfile({ ...base, denyReadPaths: ["/b", "/a"], writePaths: ["/b/z", "/a/y", "/a/x"], allowReadPaths: [] });
    expect(metadataLines(shuffled)).toEqual(metadataLines(a));
    const duplicated = buildSeatbeltProfile({ ...base, denyReadPaths: ["/a", "/a"], writePaths: ["/a/x"], allowReadPaths: [] });
    expect(metadataLines(duplicated)).toEqual(['(allow file-read-metadata (literal "/a"))']);
  });

  it("C-84 거부 루트 경로의 따옴표·역슬래시는 다른 규칙과 같은 방식으로 이스케이프된다 (T-8)", () => {
    const root = '/h/we"ird\\dir';
    const profile = buildSeatbeltProfile({ ...base, denyReadPaths: [root], writePaths: [`${root}/w`], allowReadPaths: [] });
    expect(metadataLines(profile)).toEqual(['(allow file-read-metadata (literal "/h/we\\"ird\\\\dir"))']);
    expect(profile).toContain('(deny file-read* (subpath "/h/we\\"ird\\\\dir"))');
  });

  /** 메타 줄의 literal 목록 — 한 줄이라는 것은 각 케이스가 따로 본다. */
  const metadataLiterals = (profile: string): string[] =>
    metadataLines(profile).flatMap((line) => [...line.matchAll(/\(literal "([^"]*)"\)/g)].map((m) => m[1] as string));

  it("PM-10 C-87 소유자 스펙 — 열리는 것은 데이터 폴더와 projects/ 두 literal 뿐이고, 이미 읽히는 shared/ 는 빠진다 (T-1168)", () => {
    const profile = buildSeatbeltProfile(owner);
    expect(metadataLines(profile)).toHaveLength(1);
    expect(metadataLiterals(profile)).toEqual([D, `${D}/projects`]);
  });

  it("PM-06 PM-10 C-88 다른 프로젝트 집·state/ 는 메타 줄에 없고, 새 줄은 file-read-metadata + literal 뿐이다 (T-1168)", () => {
    const spec = { ...owner, denyReadPaths: [D, `${D}/state`] };
    const profile = buildSeatbeltProfile(spec);
    const literals = metadataLiterals(profile);
    expect(literals).toEqual([D, `${D}/projects`]);
    expect(literals.some((p) => p.startsWith(`${D}/state`) || p.startsWith(`${D}/projects/`))).toBe(false);
    expect(metadataLines(profile).join("\n")).not.toMatch(/subpath|regex|prefix|file-read-data|file-read\*/);
    expect(profile).not.toContain(`(allow file-read* (subpath "${D}/projects"))`);
  });

  it("C-89 쓰기 루트가 봉인 루트의 바로 아래면 사이 폴더가 없어 루트 하나뿐이다 (T-1168)", () => {
    const profile = buildSeatbeltProfile({ ...base, denyReadPaths: [D], writePaths: [`${D}/x`], allowReadPaths: [] });
    expect(metadataLiterals(profile)).toEqual([D]);
  });

  it("C-90 세 축의 순서를 뒤섞어도 프로필이 글자까지 같다 — 커널 지문이 흔들리지 않는다 (T-1168)", () => {
    const shuffled = [
      owner,
      { ...owner, writePaths: [...owner.writePaths].reverse() },
      { ...owner, allowReadPaths: [...owner.allowReadPaths].reverse(), writePaths: [...owner.writePaths].reverse() },
    ];
    const profiles = shuffled.map((spec) => buildSeatbeltProfile(spec));
    const literals = metadataLiterals(profiles[0] as string);
    expect(new Set(literals).size).toBe(literals.length);
    for (const p of profiles) expect(metadataLines(p)).toEqual(metadataLines(profiles[0] as string));
  });

  it("C-91 재허용 경로 자신과 그 아래 사이 폴더는 이미 읽혀 빠진다 (T-1168)", () => {
    const profile = buildSeatbeltProfile({ ...base, denyReadPaths: [D], writePaths: [`${D}/a/b/c`], allowReadPaths: [`${D}/a`] });
    expect(metadataLiterals(profile)).toEqual([D]);
  });

  it("C-95 재허용이 없는 깊은 쓰기 루트 — 사이 폴더마다 한 번씩, 쓰기 루트 자신은 없다 (T-1168)", () => {
    const profile = buildSeatbeltProfile({ ...base, denyReadPaths: [D], writePaths: [`${D}/a/b/c`, `${D}/a/b/d`], allowReadPaths: [] });
    expect(metadataLiterals(profile)).toEqual([D, `${D}/a`, `${D}/a/b`]);
  });

  it("PM-06 C-94 재허용 안에 다시 봉인된 폴더는 여전히 거부되므로 줄이 나간다 — 실제 읽힘으로 판정한다 (T-1168)", () => {
    const profile = buildSeatbeltProfile({
      ...base,
      denyReadPaths: [D, `${D}/a/b`],
      writePaths: [`${D}/a/b/c`],
      allowReadPaths: [`${D}/a`],
    });
    expect(metadataLiterals(profile)).toEqual([D, `${D}/a/b`]);
  });
});

/** 사용자 프로필 파일 — 해석기가 낸 스펙의 커널 프로파일 (명세 PM-20, UP-95b). 후행 규칙이 이기므로 순서를 본다. */
describe("buildSeatbeltProfile — 사용자 프로필 (PM-20)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  it("PM-20 UP-95b 프로필 파일의 쓰기 거부 줄이 추가되고, 자기 공유 폴더 쓰기 허용보다 뒤에 온다 — 다른 줄은 그대로다", () => {
    const profileFile = `${f.sharedDir}/USER.md`;
    for (const options of [{}, { bypassOn: true }, { trust: "deferred-owner" as const }, { trust: "third-party" as const }]) {
      const spec = f.boundary(options).spec;
      const profile = buildSeatbeltProfile(spec);
      const denyLine = `(deny file-write* (subpath "${profileFile}"))`;
      expect(profile.split("\n").filter((line) => line === denyLine), JSON.stringify(options)).toEqual([denyLine]);
      const allowOwn = profile.indexOf(`(allow file-write* (subpath "${f.ownShared}"))`);
      if (allowOwn !== -1) expect(profile.indexOf(denyLine)).toBeGreaterThan(allowOwn);
      // 그 한 줄을 빼면 프로필 파일을 모르던 스펙의 프로파일과 글자까지 같다 — diff 는 추가 줄뿐이다.
      const without = buildSeatbeltProfile({ ...spec, denyWritePaths: spec.denyWritePaths.filter((p) => p !== profileFile) });
      expect(profile.split("\n").filter((line) => line !== denyLine)).toEqual(without.split("\n"));
      // 읽기 쪽: 소유자에게는 프로필 파일을 가리키는 줄이 없다 — 공용 구역의 읽기 규칙을 그대로 따른다.
      // 소유자가 아닌 세션(예약 실행·제3자)에는 읽기 거부 줄이 정확히 하나 있다 (PM-25, 2026-10-17 개정).
      const readLines = profile.split("\n").filter((line) => line.includes("file-read") && line.includes("USER.md"));
      const notOwner = "trust" in options;
      expect(readLines, JSON.stringify(options)).toEqual(notOwner ? [`(deny file-read* (subpath "${profileFile}"))`] : []);
    }
  });
});

/**
 * 셸 네트워크 축 `denyOutboundNetwork` (명세 PM-25, 2026-10-17).
 *
 * true 는 IP 차단 한 줄과 샌드박스 밖 프로세스를 거치는 출구 네 줄을 낸다(2026-10-18 T-084 D3 — 이전 기대값은
 * "규칙 한 줄만"). false 는 그 가운데 unix 소켓 거부만 내고 이름 조회 소켓을 다시 연다(2026-12-27 T-2360 — 이전
 * 기대값은 "하나도 없다").
 */
describe("buildSeatbeltProfile — 셸 네트워크 축 (PM-25)", () => {
  const RULE = "(deny network-outbound (remote ip))";
  const EXIT_RULES = [
    '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
    "(deny network-outbound (remote unix-socket))",
    "(deny lsopen)",
    "(deny appleevent-send)",
  ];
  const SOCKET_RULE = "(deny network-outbound (remote unix-socket))";
  const DNS_SOCKET_RULE = '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))';
  const TOKENS = ["remote ip", "com.apple.dnssd.service", "lsopen", "appleevent-send"];
  const withoutRule = (profile: string): string =>
    profile
      .split("\n")
      .filter(
        (l) =>
          l !== RULE &&
          !EXIT_RULES.includes(l) &&
          l !== DNS_SOCKET_RULE &&
          !l.startsWith("; network: open") &&
          !l.startsWith("; network: block every outbound IP") &&
          !l.startsWith("; network: and the exits"),
      )
      .join("\n")
      // T-1167: the keychain block now follows, so removing the network block leaves its blank line behind.
      .replace(/\n{3,}/g, "\n\n")
      .replace(/\n+$/, "");

  it("PM-25 SP-1 false 면 네트워크 축의 규칙 가운데 unix 소켓 거부만 있다", () => {
    const profile = buildSeatbeltProfile(spec);
    for (const token of TOKENS) expect(profile, token).not.toContain(token);
    // 2026-11-09 T-1167: 이전 기대값은 "마지막 줄이 .aws 읽기 거부" — 모든 프로필이 키체인 줄로 끝난다.
    // 2026-12-27 T-2360: 이전 기대값은 읽기 거부 바로 뒤가 키체인 — 그 사이에 소켓 두 줄이 있다.
    expect(profile).toContain('(deny file-read* (subpath "/home/u/.aws"))\n\n; network: open');
    expect(profile).toContain(`${SOCKET_RULE}\n${DNS_SOCKET_RULE}\n\n; keychain:`);
    expect(profile.endsWith('(global-name "com.apple.securityd"))')).toBe(true);
  });

  // 2026-10-18 T-084 D3: 이전 기대값은 "규칙 한 줄이 정확히 한 번" — 출구 네 줄이 함께 나온다.
  it("PM-25 SP-2 true 면 다섯 규칙이 각각 정확히 한 번 나오고, 네트워크 줄들을 빼면 둘이 같다", () => {
    const off = buildSeatbeltProfile(spec);
    const on = buildSeatbeltProfile({ ...spec, denyOutboundNetwork: true });
    for (const rule of [RULE, ...EXIT_RULES]) expect(on.split("\n").filter((l) => l === rule), rule).toHaveLength(1);
    // 2026-12-27 T-2360: 이전 기대값은 `off` 그대로 — false 쪽에도 소켓 줄이 있어 둘 다 뺀다.
    expect(withoutRule(on)).toBe(withoutRule(off));
  });

  it("PM-25 SP-3 승인된 명령 입구(denyOutboundNetwork:false)의 프로필에는 출구 네 줄 가운데 unix 소켓 거부만 있다", () => {
    const approved = buildSeatbeltProfile({ ...spec, denyOutboundNetwork: false }).split("\n");
    expect(EXIT_RULES.filter((rule) => approved.includes(rule))).toEqual([SOCKET_RULE]);
  });
});

/**
 * 키체인 데몬 통로 (명세 PM-06, T-1167, 사용자 결정 2026-11-09).
 *
 * 키체인 파일은 봉인돼 있지만 `security` 는 샌드박스 밖 데몬에 묻는다 — 소유자 셸을 포함한 모든 셸 프로필이
 * mach 두 이름을 거부한다. 끌 수 있는 축이 없다.
 */
describe("buildSeatbeltProfile — 키체인 데몬 (PM-06)", () => {
  const H = "/home/u";
  const base: SandboxSpec = spec;
  const variants: Record<string, SandboxSpec> = {
    owner: base,
    approvedCommand: { ...base, denyOutboundPorts: [4317] },
    bypass: { ...base, denyUnlinkRoots: ["/", H], broadWrite: { denyWrite: [`${H}/.zshrc`], denyWriteSegments: [] } },
    cron: { ...base, denyOutboundNetwork: true, narrowRead: { denyRoots: [H], allowRoots: [`${H}/.nvm`] } },
    thirdParty: { ...base, writePaths: [], denyOutboundNetwork: true, narrowRead: { denyRoots: [H], allowRoots: [] } },
    noWrite: { ...base, writePaths: [], denyReadPaths: [] },
  };
  const count = (text: string, needle: string): number => text.split(needle).length - 1;
  const isKeychainLine = (line: string): boolean =>
    line.startsWith("(deny mach-lookup") && KEYCHAIN_MACH_SERVICES.every((name) => line.includes(`(global-name "${name}")`));

  it.each(Object.keys(variants))("PM-06 KC-U1·KC-U2 %s — 키체인 거부 줄이 정확히 하나, 두 이름이 각 한 번", (name) => {
    const profile = buildSeatbeltProfile(variants[name]!);
    expect(profile.split("\n").filter(isKeychainLine)).toHaveLength(1);
    for (const service of KEYCHAIN_MACH_SERVICES) expect(count(profile, `"${service}"`), service).toBe(1);
  });

  it.each(["owner", "cron", "bypass"])("KC-U3 %s — 키체인 줄이 마지막이고 그 뒤에 파일 연산 규칙이 없다", (name) => {
    const lines = buildSeatbeltProfile(variants[name]!).split("\n");
    const keychain = lines.findIndex(isKeychainLine);
    const lastFileRule = lines.reduce((last, line, index) => (/^\((allow|deny) file-/.test(line) ? index : last), -1);
    expect(keychain).toBeGreaterThan(lastFileRule);
    expect(keychain).toBe(lines.length - 1);
  });
});
