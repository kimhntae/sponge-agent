/**
 * `realpathOrSelf`·`normalizeSandboxSpec`(`platform/sandbox/normalize.ts`) 유닛 테스트.
 *
 * 2026-08-22 이전엔 이 파일에 대응하는 테스트가 **하나도 없었다** — 샌드박스 경계
 * 정확성에 직결되는 함수인데도, 리프가 존재하지 않는 경로에서 정규화가 통째로 스킵되는 실제 버그가
 * `fs-tools.test.ts`의 간접 실패로만 드러났다. 이 파일이 그 사각을 없앤다.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { realpathOrSelf, realpathParentOrSelf, normalizeSandboxSpec, resolveShellPath } from "../../../src/platform/sandbox/normalize.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

describe("realpathOrSelf", () => {
  it("존재하는 경로는 그대로 realpath한다", () => {
    const root = makeTempDir("sponge-normalize-");
    try {
      const file = path.join(root, "exists.txt");
      fs.writeFileSync(file, "x");
      expect(realpathOrSelf(file)).toBe(fs.realpathSync.native(file));
    } finally {
      cleanupDir(root);
    }
  });

  /**
   * 이번 버그의 핵심 시나리오 — `write_file`이 tmpdir 아래 심링크를 경유하는 위치에
   * **아직 없는 파일**을 쓰려는 경우. 실제 `os.tmpdir()`의 `/var`↔`/private/var`
   * 심링크에 의존하지 않고 테스트 안에서 직접 심링크를 만들어 결정적으로 재현한다.
   */
  it("리프가 없어도 심링크를 경유하는 부모는 정규화한다", () => {
    const root = makeTempDir("sponge-normalize-");
    try {
      const real = path.join(root, "real-dir");
      fs.mkdirSync(real);
      const link = path.join(root, "link-dir");
      fs.symlinkSync(real, link);

      const missingLeaf = path.join(link, "not-created-yet.txt");
      const result = realpathOrSelf(missingLeaf);

      // link-dir가 real-dir로 해석되고, 존재하지 않는 파일명은 그대로 붙는다.
      expect(result).toBe(path.join(fs.realpathSync.native(real), "not-created-yet.txt"));
      expect(result).not.toContain("link-dir");
    } finally {
      cleanupDir(root);
    }
  });

  it("여러 단계가 동시에 없어도(mkdir -p 형태) 존재하는 조상까지 해석한다", () => {
    const root = makeTempDir("sponge-normalize-");
    try {
      const real = path.join(root, "real-dir");
      fs.mkdirSync(real);
      const link = path.join(root, "link-dir");
      fs.symlinkSync(real, link);

      const deepMissing = path.join(link, "a", "b", "c.txt");
      const result = realpathOrSelf(deepMissing);

      expect(result).toBe(path.join(fs.realpathSync.native(real), "a", "b", "c.txt"));
    } finally {
      cleanupDir(root);
    }
  });

  it("부모까지 완전히 없어도 예외를 던지지 않고 유효한 값을 반환한다", () => {
    const root = makeTempDir("sponge-normalize-");
    try {
      const nowhere = path.join(root, "ghost", "deeper", "file.txt");
      expect(() => realpathOrSelf(nowhere)).not.toThrow();
      // root 자체는 존재하므로 그 지점까지는 정규화되고 나머지는 원본 세그먼트다.
      expect(realpathOrSelf(nowhere)).toBe(path.join(fs.realpathSync.native(root), "ghost", "deeper", "file.txt"));
    } finally {
      cleanupDir(root);
    }
  });

  it("완전히 존재하지 않는 절대경로도(조상 포함) 원본과 동등한 값을 돌려준다 — 기존 취지 보존", () => {
    // 미생성 홈 하위 파일(예: ~/.aws) 시나리오 — 목록에서 떨어뜨리지 않는다는 취지가
    // 깨지지 않는지 확인. 시스템 루트("/")는 항상 존재하므로 재귀가 정상 종료된다.
    const nowhere = "/sponge-test-does-not-exist-xyz/.aws";
    expect(() => realpathOrSelf(nowhere)).not.toThrow();
    expect(realpathOrSelf(nowhere)).toBe(nowhere);
  });

  it("파일시스템 루트에서 재귀가 종료된다 (무한 루프 아님)", () => {
    expect(() => realpathOrSelf("/")).not.toThrow();
  });
});

/** T-707 — 없는 칸 뒤의 `..` 를 접은 다음 남는 경로도 realpath 한다 (run 20261105_t707-literal-dotdot §5 N-T1~N-T6). */
describe("realpathOrSelf — 없는 칸 뒤 `..` (T-707)", () => {
  function fixture(): { base: string; R: string; L: string } {
    const base = fs.realpathSync.native(makeTempDir("sponge-dotdot-"));
    const R = path.join(base, "R");
    fs.mkdirSync(R);
    fs.writeFileSync(path.join(R, "f"), "x");
    const L = path.join(base, "L");
    fs.symlinkSync(R, L);
    return { base, R, L };
  }
  const hasDotDot = (p: string): boolean => p.split("/").includes("..");

  it("N-T1 T-707 없는 칸 뒤 `..` 다음의 링크까지 푼다", () => {
    const { base, R } = fixture();
    try {
      expect(realpathOrSelf(`${base}/nonexist/../L/f`)).toBe(path.join(R, "f"));
    } finally {
      cleanupDir(base);
    }
  });

  it("N-T2 T-707 리프가 없어도 `..` 뒤의 링크를 푼다", () => {
    const { base, R } = fixture();
    try {
      expect(realpathOrSelf(`${base}/nonexist/../L/missing`)).toBe(path.join(R, "missing"));
      expect(realpathOrSelf(`${base}/n1/n2/../../L/missing`)).toBe(path.join(R, "missing"));
    } finally {
      cleanupDir(base);
    }
  });

  it("N-T3 T-707 `..` 가 여럿이어도 재귀가 끝나고 결과에 `..` 가 없다", () => {
    const { base } = fixture();
    try {
      for (const input of ["/nonexist/..", "/nonexist/../..", "/..", `${base}/n1/../n2/../n3/..`, `${base}/a/../../../../..`]) {
        const result = realpathOrSelf(input);
        expect(hasDotDot(result)).toBe(false);
      }
      expect(realpathOrSelf("/nonexist/..")).toBe("/");
      expect(realpathOrSelf("/nonexist/../..")).toBe("/");
      expect(realpathOrSelf("/..")).toBe("/");
    } finally {
      cleanupDir(base);
    }
  });

  it("N-T4 T-707 `..` 없는 입력의 결과는 그대로다", () => {
    const { base, R, L } = fixture();
    try {
      expect(realpathOrSelf(`${L}/f`)).toBe(path.join(R, "f"));
      expect(realpathOrSelf(`${L}/missing`)).toBe(path.join(R, "missing"));
      expect(realpathOrSelf(`${base}/q/r/s`)).toBe(`${base}/q/r/s`);
      expect(realpathOrSelf("/")).toBe("/");
    } finally {
      cleanupDir(base);
    }
  });

  it.runIf(process.platform === "darwin")("N-T5 T-707 macOS — `/nonexist/../etc/hosts`·`/tmp/../etc/hosts` 는 /private/etc/hosts", () => {
    expect(realpathOrSelf("/nonexist/../etc/hosts")).toBe("/private/etc/hosts");
    expect(realpathOrSelf("/tmp/../etc/hosts")).toBe("/private/etc/hosts");
  });

  it("N-T6 T-707 resolveShellPath 도 같은 값을 낸다 (full·parent)", () => {
    const { base, R } = fixture();
    try {
      expect(resolveShellPath(`${base}/nonexist/../L/f`, "full")).toBe(path.join(R, "f"));
      expect(resolveShellPath(`${base}/nonexist/../L/f`, "parent")).toBe(path.join(R, "f"));
    } finally {
      cleanupDir(base);
    }
  });
});

describe("normalizeSandboxSpec", () => {
  it("writePaths·denyReadPaths를 각각 realpathOrSelf로 정규화하고 중복을 제거한다", () => {
    const root = makeTempDir("sponge-normalize-spec-");
    try {
      const real = path.join(root, "real-dir");
      fs.mkdirSync(real);
      const link = path.join(root, "link-dir");
      fs.symlinkSync(real, link);

      const spec = normalizeSandboxSpec({
        writePaths: [link, real], // 같은 실제 경로를 두 표기로 — dedupe 확인
        denyWritePaths: [],
        denyReadPaths: [link], allowReadPaths: [],
        denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
        broadWrite: null, narrowRead: null,
      });

      const expected = fs.realpathSync.native(real);
      expect(spec.writePaths).toEqual([expected]);
      expect(spec.denyReadPaths).toEqual([expected]);
    } finally {
      cleanupDir(root);
    }
  });

  it("멱등이다 — 이미 정규화된 스펙을 다시 넣어도 같은 결과", () => {
    const root = makeTempDir("sponge-normalize-spec-");
    try {
      const once = normalizeSandboxSpec({ writePaths: [root], denyWritePaths: [], denyReadPaths: [], allowReadPaths: [], denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [], broadWrite: null, narrowRead: null });
      const twice = normalizeSandboxSpec(once);
      expect(twice).toEqual(once);
    } finally {
      cleanupDir(root);
    }
  });

  it("PM-06 denyOutboundPort는 경로가 아니라 realpath 변환 없이 그대로 통과한다", () => {
    const root = makeTempDir("sponge-normalize-spec-");
    try {
      const spec = normalizeSandboxSpec({
        writePaths: [root],
        denyWritePaths: [],
        denyReadPaths: [],
        allowReadPaths: [],
        denyOutboundPorts: [4317], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
        broadWrite: null, narrowRead: null,
      });
      expect(spec.denyOutboundPorts).toEqual([4317]);
    } finally {
      cleanupDir(root);
    }
  });
});

/**
 * 쓰기 carve-out 축의 생존 (2026-09-18 — 이 작업의 최대 위험).
 *
 * `normalizeSandboxSpec`은 객체를 **새로 짓는다**. 새 축을 매핑에 넣지 않으면 타입 오류도
 * 런타임 오류도 테스트 실패도 없이 carve-out만 증발한다 — 경계가 조용히 열리는 것이다.
 */
describe("normalizeSandboxSpec — denyUnlinkRoots (T-1753)", () => {
  it.runIf(process.platform === "darwin")("T-1753 NU-CR1 macOS — 핵심 경로 뿌리도 realpath 된다(`/var` → `/private/var`), `/` 는 그대로", () => {
    const root = makeTempDir("sponge-normalize-roots-");
    try {
      const spelled = root.replace(/^\/private\/var\//, "/var/");
      const spec = normalizeSandboxSpec({
        writePaths: [], denyWritePaths: [], denyReadPaths: [], allowReadPaths: [],
        denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: ["/", spelled],
        broadWrite: null, narrowRead: null,
      });
      expect(spelled.startsWith("/var/")).toBe(true);
      expect(spec.denyUnlinkRoots).toEqual(["/", fs.realpathSync.native(root)]);
      expect(spec.denyUnlinkRoots[1]?.startsWith("/private/var/")).toBe(true);
    } finally {
      cleanupDir(root);
    }
  });
});

describe("normalizeSandboxSpec — denyWritePaths", () => {
  it("정규화 왕복 후에도 축이 살아 있다", () => {
    const root = makeTempDir("sponge-normalize-carve-");
    try {
      const spec = normalizeSandboxSpec({
        writePaths: [root],
        denyWritePaths: [path.join(root, "memory.md")],
        denyReadPaths: [], allowReadPaths: [],
        denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
        broadWrite: null, narrowRead: null,
      });
      expect(spec.denyWritePaths).toHaveLength(1);
    } finally {
      cleanupDir(root);
    }
  });

  it("아직 없는 파일도 존재하는 조상 기준으로 정규화된다", () => {
    const root = makeTempDir("sponge-normalize-carve-");
    try {
      const spec = normalizeSandboxSpec({
        writePaths: [root],
        denyWritePaths: [path.join(root, "memory.md")], // 미생성 — 개인층의 정상 상태
        denyReadPaths: [], allowReadPaths: [],
        denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
        broadWrite: null, narrowRead: null,
      });
      const expected = path.join(fs.realpathSync.native(root), "memory.md");
      expect(spec.denyWritePaths).toEqual([expected]);
    } finally {
      cleanupDir(root);
    }
  });

  it("멱등이다 — carve-out 포함", () => {
    const root = makeTempDir("sponge-normalize-carve-");
    try {
      const once = normalizeSandboxSpec({
        writePaths: [root],
        denyWritePaths: [path.join(root, "memory.md")],
        denyReadPaths: [], allowReadPaths: [],
        denyOutboundPorts: [], denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
        broadWrite: null, narrowRead: null,
      });
      expect(normalizeSandboxSpec(once)).toEqual(once);
    } finally {
      cleanupDir(root);
    }
  });
});

/**
 * `realpathParentOrSelf` — 부모까지만 realpath 하고 마지막 항목은 그대로 둔다.
 * bash 게이트가 리터럴 경로를 판정하기 전에 쓰는 형태(설계 D2 ⓐ)이고, `fs/shared.ts` 의
 * `toDeletionTarget` 이 같은 규약을 공유한다(D3).
 */
describe("realpathParentOrSelf", () => {
  it("N-1 폴더 링크 아래의 없는 항목은 링크를 풀고 항목 이름은 그대로 붙인다", () => {
    const root = makeTempDir("sponge-normalize-parent-");
    try {
      const real = path.join(root, "R");
      fs.mkdirSync(real);
      const link = path.join(root, "L");
      fs.symlinkSync(real, link);
      expect(realpathParentOrSelf(path.join(link, "x"))).toBe(path.join(fs.realpathSync.native(real), "x"));
    } finally {
      cleanupDir(root);
    }
  });

  it("N-2 마지막 항목이 파일 링크여도 풀지 않는다 — 링크 항목 자체가 대상이다", () => {
    const root = makeTempDir("sponge-normalize-parent-");
    try {
      const real = path.join(root, "R");
      const outside = path.join(root, "O");
      fs.mkdirSync(real);
      fs.mkdirSync(outside);
      const target = path.join(outside, "f");
      fs.writeFileSync(target, "x");
      const leaf = path.join(real, "leaf");
      fs.symlinkSync(target, leaf);
      expect(realpathParentOrSelf(leaf)).toBe(path.join(fs.realpathSync.native(real), "leaf"));
      expect(realpathOrSelf(leaf)).toBe(fs.realpathSync.native(target)); // 대조: 전부 풀면 O/f
    } finally {
      cleanupDir(root);
    }
  });

  it("N-3 여러 단계가 없어도(mkdir -p 형태) 존재하는 조상까지 해석하고 예외가 없다", () => {
    const root = makeTempDir("sponge-normalize-parent-");
    try {
      const real = path.join(root, "R");
      fs.mkdirSync(real);
      const link = path.join(root, "L");
      fs.symlinkSync(real, link);
      const deep = path.join(link, "a", "b", "c");
      expect(() => realpathParentOrSelf(deep)).not.toThrow();
      expect(realpathParentOrSelf(deep)).toBe(path.join(fs.realpathSync.native(real), "a", "b", "c"));
    } finally {
      cleanupDir(root);
    }
  });

  it("N-4 파일시스템 루트는 그대로다", () => {
    expect(realpathParentOrSelf("/")).toBe("/");
  });

  it("N-5 이미 realpath 인 경로와 완전히 없는 절대경로는 입력과 같다(멱등)", () => {
    const root = makeTempDir("sponge-normalize-parent-");
    try {
      const real = fs.realpathSync.native(root);
      const file = path.join(real, "exists.txt");
      fs.writeFileSync(file, "x");
      expect(realpathParentOrSelf(file)).toBe(file);
      expect(realpathParentOrSelf(realpathParentOrSelf(file))).toBe(file);
      expect(realpathParentOrSelf("/nonexistent-xyz/q")).toBe("/nonexistent-xyz/q");
    } finally {
      cleanupDir(root);
    }
  });
});

describe("normalizeSandboxSpec — 셸 네트워크 축 (PM-25)", () => {
  it.each([true, false])("PM-25 NZ-1 denyOutboundNetwork=%s 는 값 그대로 통과한다", (denyOutboundNetwork) => {
    const normalized = normalizeSandboxSpec({
      writePaths: ["/nonexistent-sponge-nz/a"],
      denyWritePaths: [],
      denyReadPaths: [],
      allowReadPaths: [],
      denyOutboundPorts: [4317],
      denyOutboundNetwork,
      denyUnlinkPaths: [], denyUnlinkRoots: [],
      broadWrite: null, narrowRead: null,
    });
    expect(normalized.denyOutboundNetwork).toBe(denyOutboundNetwork);
    expect(normalized.denyOutboundPorts).toEqual([4317]);
  });
});

describe("PM-25 KR-4 normalizeSandboxSpec — denyReadPaths 는 realpath 기준", () => {
  it("심볼릭 링크 조상 아래 memory.md 도 실제 경로로 정규화된다", () => {
    const root = makeTempDir("sponge-normalize-kr4-");
    try {
      const real = path.join(root, "real");
      fs.mkdirSync(real, { recursive: true });
      const link = path.join(root, "link");
      fs.symlinkSync(real, link);
      const spec = normalizeSandboxSpec({
        writePaths: [link],
        denyWritePaths: [],
        denyReadPaths: [path.join(link, "memory.md")],
        allowReadPaths: [],
        denyOutboundPorts: [],
        denyOutboundNetwork: false, denyUnlinkPaths: [], denyUnlinkRoots: [],
        broadWrite: null, narrowRead: null,
      });
      expect(spec.denyReadPaths).toEqual([path.join(fs.realpathSync.native(real), "memory.md")]);
    } finally {
      cleanupDir(root);
    }
  });
});

/**
 * `resolveShellPath` — 셸 명령이 보는 경로의 모양 (run 20261103_t316-proc-self §5 N1~N6, T-316).
 * `/proc` 은 Gateway 프로세스에서 풀지 않고(normalize 만), 그 밖은 기존 두 함수와 같은 값이다.
 */
describe("resolveShellPath (T-316)", () => {
  it("T-316 N1 /proc/self/status (full) 는 적힌 그대로 — Gateway pid 로 풀지 않는다", () => {
    const result = resolveShellPath("/proc/self/status", "full");
    expect(result).toBe("/proc/self/status");
    expect(result).not.toContain(String(process.pid));
  });

  it("T-316 N2 /proc/self/status (parent) 도 적힌 그대로", () => {
    expect(resolveShellPath("/proc/self/status", "parent")).toBe("/proc/self/status");
  });

  it("T-316 N3 /proc 아래 .. 는 normalize 만 한다", () => {
    expect(resolveShellPath("/proc/self/../1/status", "full")).toBe("/proc/1/status");
  });

  it("T-316 N4 비 /proc 링크는 full·parent 각각 기존 함수와 같은 값", () => {
    const root = makeTempDir("sponge-normalize-t316-");
    try {
      const real = path.join(root, "real");
      fs.mkdirSync(real);
      fs.writeFileSync(path.join(real, "x"), "x");
      const link = path.join(root, "link");
      fs.symlinkSync(path.join(real, "x"), link);
      expect(resolveShellPath(link, "full")).toBe(realpathOrSelf(link));
      expect(resolveShellPath(link, "full")).toBe(fs.realpathSync.native(path.join(real, "x")));
      expect(resolveShellPath(link, "parent")).toBe(realpathParentOrSelf(link));
      expect(resolveShellPath(link, "parent")).not.toBe(resolveShellPath(link, "full"));
    } finally {
      cleanupDir(root);
    }
  });

  it("T-316 N5 없는 비 /proc 경로도 던지지 않고 realpathOrSelf 와 같은 값", () => {
    const missing = "/definitely/not/here/sponge-t316/x.txt";
    expect(() => resolveShellPath(missing, "full")).not.toThrow();
    expect(resolveShellPath(missing, "full")).toBe(realpathOrSelf(missing));
  });

  // Linux 전용: /proc 가 없는 macOS 에서는 realpath 가 `..` 앞의 /proc 를 지나지 못해 /etc 가 /private/etc 로 풀리지 않는다.
  // 그 경로는 커널도 열 수 없으므로(ENOENT) 판정이 달라도 구멍이 아니다 — 이 케이스의 전제는 /proc 가 있는 Linux 다.
  it.runIf(process.platform === "linux")("T-316 N6 /proc/../etc/hostname 은 /proc 이 아니다 — realpathOrSelf(/etc/hostname) 과 같은 값", () => {
    expect(resolveShellPath("/proc/../etc/hostname", "full")).toBe(realpathOrSelf("/etc/hostname"));
  });
});
