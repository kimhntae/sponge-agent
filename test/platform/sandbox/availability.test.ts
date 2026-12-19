import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { detectSandboxAvailability, BWRAP_PROBE_TIMEOUT_MS } from "../../../src/platform/sandbox/availability.js";
import { describeKernel, machineSandbox } from "../../helpers/kernel-backend.js";

describe("detectSandboxAvailability", () => {
  it("A-8 darwin + sandbox-exec 존재 시 available", () => {
    const result = detectSandboxAvailability({ platform: "darwin", fileExists: () => true });
    expect(result).toEqual({ kind: "available", backend: "macos-seatbelt" });
  });

  it("darwin이지만 sandbox-exec가 없으면 unavailable", () => {
    const result = detectSandboxAvailability({ platform: "darwin", fileExists: () => false });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") {
      expect(result.reason).toContain("sandbox-exec");
    }
  });

  it("win32 는 백엔드가 없어 unavailable", () => {
    const result = detectSandboxAvailability({ platform: "win32", fileExists: () => true });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") {
      expect(result.reason).toContain("win32");
    }
  });

  // 탐지 실패를 예외로 던지면 호출부가 bash 를 감출 수 없고 사유도 로그에 남지 않는다.
  it("탐지 중 예외가 나도 throw하지 않고 unavailable로 표현한다", () => {
    const result = detectSandboxAvailability({
      platform: "darwin",
      fileExists: () => {
        throw new Error("EACCES");
      },
    });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") {
      expect(result.reason).toContain("EACCES");
    }
  });

  it("실제 환경에서도 throw하지 않는다", () => {
    expect(() => detectSandboxAvailability({ searchPath: process.env["PATH"] })).not.toThrow();
  });

  describe("Linux (주입)", () => {
    const linux = {
      platform: "linux" as const,
      arch: "x64",
      probe: () => ({ ok: true as const }),
      tunUsable: () => true,
    };

    it("/dev/net/tun 을 쓸 수 없으면 unavailable, 이유에 그 장치", () => {
      const result = detectSandboxAvailability({
        ...linux,
        searchPath: "/opt/bin",
        isExecutable: () => true,
        tunUsable: () => false,
      });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") expect(result.reason).toContain("/dev/net/tun");
    });

    it("A-1 PATH 에 bwrap 이 없으면 unavailable, 이유에 bwrap 과 설치 안내", () => {
      const result = detectSandboxAvailability({ ...linux, searchPath: "/nowhere", isExecutable: () => false });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") {
        expect(result.reason).toContain("bwrap");
        expect(result.reason).toContain("apt install bubblewrap slirp4netns");
      }
    });

    it("A-2 bwrap 은 있고 slirp4netns 가 없으면 unavailable (무네트워크 세션만 여는 일은 없다)", () => {
      const result = detectSandboxAvailability({
        ...linux,
        searchPath: "/opt/bin",
        isExecutable: (p) => p === "/opt/bin/bwrap",
      });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") {
        expect(result.reason).toContain("slirp4netns");
        expect(result.reason).not.toMatch(/bwrap and/);
      }
    });

    it("A-4 지원 밖 아키텍처는 unavailable, 이유에 아키텍처", () => {
      const result = detectSandboxAvailability({ ...linux, arch: "riscv64", isExecutable: () => true });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") expect(result.reason).toContain("riscv64");
    });

    it("namespace 프로브가 실패하면 unavailable, 이유가 user namespace 를 말한다", () => {
      const result = detectSandboxAvailability({
        ...linux,
        searchPath: "/opt/bin",
        isExecutable: () => true,
        probe: () => ({ ok: false, reason: "setting up uid map: Permission denied" }),
      });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") {
        expect(result.reason).toContain("user namespaces");
        expect(result.reason).toContain("Permission denied");
      }
    });

    // T-176 F-2 — socat 도 찾는다(스펙 결정: 가용성 판정에 넣는다). 모든 실행 파일이 있는 이 입력에서는 socat 경로도 실린다.
    it("다 갖추면 available + 찾은 도구 경로 (T-1035 A1: mkfifo 경로도 실린다)", () => {
      const result = detectSandboxAvailability({ ...linux, searchPath: "/a:/opt/bin", isExecutable: (p) => p.startsWith("/opt/bin/") });
      expect(result).toEqual({
        kind: "available",
        backend: "linux-bwrap",
        tools: { bwrap: "/opt/bin/bwrap", slirp4netns: "/opt/bin/slirp4netns", mkfifo: "/opt/bin/mkfifo", socat: "/opt/bin/socat" },
      });
    });

    // T-176 F-2 — socat 은 Claude Code 의 Linux 샌드박스만 쓴다. sponge 셸 가용성은 socat 과 무관하다.
    it("S-1 필수 도구 + socat 이 있으면 available, tools.socat 은 찾은 경로", () => {
      const result = detectSandboxAvailability({ ...linux, searchPath: "/a:/opt/bin", isExecutable: (p) => p.startsWith("/opt/bin/") });
      expect(result.kind).toBe("available");
      if (result.kind !== "available" || result.backend !== "linux-bwrap") return;
      expect(result.tools.socat).toBe("/opt/bin/socat");
    });

    it("S-2 socat 이 없어도 가용성은 그대로, tools 에 socat 키가 없다", () => {
      const result = detectSandboxAvailability({
        ...linux,
        searchPath: "/a:/opt/bin",
        isExecutable: (p) => p.startsWith("/opt/bin/") && !p.endsWith("/socat"),
      });
      expect(result.kind).toBe("available");
      if (result.kind !== "available" || result.backend !== "linux-bwrap") return;
      expect(result.tools.bwrap).toBe("/opt/bin/bwrap");
      expect(result.tools.slirp4netns).toBe("/opt/bin/slirp4netns");
      expect("socat" in result.tools).toBe(false);
    });

    it("S-3 bwrap 이 없으면 socat 이 있어도 unavailable (A-1 과 같은 이유)", () => {
      const result = detectSandboxAvailability({ ...linux, searchPath: "/opt/bin", isExecutable: (p) => p === "/opt/bin/socat" });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") expect(result.reason).toContain("bwrap");
    });

    it("S-4 darwin 은 socat 탐지와 무관하게 A-8 그대로", () => {
      expect(detectSandboxAvailability({ platform: "darwin", fileExists: () => true, searchPath: "/opt/bin", isExecutable: () => true })).toEqual({
        kind: "available",
        backend: "macos-seatbelt",
      });
    });

    it("T-1035 A2 mkfifo 가 없어도 가용성은 그대로, tools 에 mkfifo 키가 없다", () => {
      const result = detectSandboxAvailability({
        ...linux,
        searchPath: "/a:/opt/bin",
        isExecutable: (p) => p.startsWith("/opt/bin/") && !p.endsWith("/mkfifo"),
      });
      expect(result.kind).toBe("available");
      if (result.kind !== "available" || result.backend !== "linux-bwrap") return;
      expect(result.tools.bwrap).toBe("/opt/bin/bwrap");
      expect(result.tools.slirp4netns).toBe("/opt/bin/slirp4netns");
      expect("mkfifo" in result.tools).toBe(false);
    });
  });
});

describeKernel(
  "detectSandboxAvailability — 실커널",
  () => {
    let dir: string;
    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), "sponge-detect-"));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const tools = (): { bwrap: string; slirp4netns: string } => {
      const a = machineSandbox();
      if (a.kind !== "available" || a.backend !== "linux-bwrap") throw new Error("linux only");
      return a.tools;
    };
    const script = (name: string, body: string): void => {
      const p = path.join(dir, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
    };

    it("A-7 이 기계는 available, backend linux-bwrap", () => {
      const a = machineSandbox();
      expect(a).toMatchObject({ kind: "available", backend: "linux-bwrap" });
    });

    it("A-3 user namespace 를 만들 수 없는 곳에서는 unavailable (중첩 --disable-userns)", () => {
      const { bwrap, slirp4netns } = tools();
      const sub = path.join(dir, "nouserns");
      mkdirSync(sub);
      writeFileSync(
        path.join(sub, "bwrap"),
        `#!/bin/sh\nexec ${bwrap} --unshare-user --disable-userns --ro-bind / / --dev /dev --proc /proc -- ${bwrap} "$@"\n`,
      );
      chmodSync(path.join(sub, "bwrap"), 0o755);
      writeFileSync(path.join(sub, "slirp4netns"), `#!/bin/sh\nexec ${slirp4netns} "$@"\n`);
      chmodSync(path.join(sub, "slirp4netns"), 0o755);
      const result = detectSandboxAvailability({ searchPath: sub });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") expect(result.reason).toContain("user namespaces");
    });

    it(
      "A-5 영원히 자는 bwrap 도 제한 시간 안에 unavailable 로 끝난다",
      () => {
        script("bwrap", "sleep 1000");
        script("slirp4netns", "exit 0");
        const started = Date.now();
        const result = detectSandboxAvailability({ searchPath: dir });
        expect(result.kind).toBe("unavailable");
        expect(Date.now() - started).toBeLessThanOrEqual(10_000);
        expect(BWRAP_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
      },
      20_000,
    );

  },
  { only: "linux-bwrap" },
);

// 실커널 묶음 밖에 둔다 — 이 상태에서는 백엔드가 없어 그 묶음이 통째로 skip 되기 때문이다.
describe("A-6 (CI 전용)", () => {
  it.runIf(process.env["SPONGE_EXPECT_USERNS_BLOCKED"] === "1")(
    "A-6 (CI) AppArmor 가 비-root user namespace 를 막은 러너에서는 unavailable",
    () => {
      const result = detectSandboxAvailability({ searchPath: process.env["PATH"] });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") expect(result.reason).toContain("user namespaces");
    },
  );
});
