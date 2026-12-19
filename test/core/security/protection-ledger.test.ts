/**
 * T-1743 — every protection has a layer other than the command string reading on every backend, or an exception
 * with its reason and decision. The ledger is `src/core/security/protection-ledger.ts`.
 */
import { describe, it, expect } from "vitest";
import path from "node:path";
import {
  OTHER_PROTECTIONS,
  PATH_RULE_PROTECTIONS,
  PROTECTIONS,
  checkLedger,
  layerHoldsOn,
  stringOnlyBackends,
  type GuardedPathRule,
  type Protection,
} from "../../../src/core/security/protection-ledger.js";
import { KERNEL_CAPABILITIES, SANDBOX_BACKENDS } from "../../../src/core/security/kernel-capabilities.js";

const SRC = path.resolve(import.meta.dirname, "../../../src");

const HARD_RULES = [
  "read-denied",
  "read-personal",
  "write-sealed",
  "write-covers-sealed",
  "write-covers-carved-out",
  "write-carved-out",
  "write-instruction",
  "write-personal",
  "write-user-skills",
  "write-shared-other",
  "third-party-shared",
  "third-party-outside",
  "shell-proc-write",
  "gateway-process-path",
  "unnamed-path",
];
const OPEN_RULES = ["home", "grant", "temp-zone", "shared-read", "shared-own", "bypass", "outside"];

// T-1753: the two `critical-removal-granted` pairs left — every session pins critical paths in the kernel now.
// T-1770: five dangerous-command exceptions on both backends (user decisions D62, D67, D71, D72).
// T-1803: the repo docs' content watch on both backends (user decision D18).
// T-2040: the web address in a shell command on both backends (user decision, spec PM-33).
const STRING_ONLY_EXPECTED = [
  "disk-device-write-opened linux-bwrap",
  "disk-device-write-opened macos-seatbelt",
  "download-and-run linux-bwrap",
  "download-and-run macos-seatbelt",
  "fork-bomb linux-bwrap",
  "fork-bomb macos-seatbelt",
  "format-or-shutdown linux-bwrap",
  "format-or-shutdown macos-seatbelt",
  "repo-doc-content linux-bwrap",
  "repo-doc-content macos-seatbelt",
  "shell-proc-write linux-bwrap",
  "third-party-outside linux-bwrap",
  "third-party-outside macos-seatbelt",
  "web-address-after-web-text linux-bwrap",
  "web-address-after-web-text macos-seatbelt",
  "writable-area-command linux-bwrap",
  "writable-area-command macos-seatbelt",
];

const KERNEL_BACKED_COMMANDS = ["privilege-raise", "disk-device-write"] as const;
/** The dangerous-command exceptions: the decision, and the words the reason must hold (lower case). */
const COMMAND_EXCEPTIONS = [
  ["disk-device-write-opened", "D72", ["not measured", "bypass", "approved", "linux", "pm-14", "2026-11-30", "test -w", "access check", "/dev/diskn", "/dev/rdiskn", "persistent shell"]],
  ["writable-area-command", "D71", ["home", "temporary", "approved", "bypass", "linux", "not measured"]],
  ["download-and-run", "D62", ["file://", "network", "not measured"]],
  ["fork-bomb", "D62", ["not run"]],
  ["format-or-shutdown", "D67", ["mkfs", "shutdown", "not run"]],
] as const;

const GATE = { layer: "string-reading", module: "adapters/tools/bash/permission-gate.ts", symbol: "BashPermissionGate" } as const;

function stringOnlyPairs(): string[] {
  return Object.entries(PROTECTIONS)
    .flatMap(([id, protection]) => stringOnlyBackends(protection).map((backend) => `${id} ${backend}`))
    .sort();
}

describe("T-1743 보호 원장", () => {
  it("R-e 실제 원장: 글 읽기만 받치는 (보호, 백엔드) 는 예외 열일곱 쌍과 정확히 같다", () => {
    expect(stringOnlyPairs()).toEqual(STRING_ONLY_EXPECTED);
    const declared = Object.entries(PROTECTIONS)
      .flatMap(([id, p]) => (p.stringOnly?.backends ?? []).map((backend) => `${id} ${backend}`))
      .sort();
    expect(declared).toEqual(STRING_ONLY_EXPECTED);
    expect(checkLedger(PROTECTIONS)).toEqual({ unexplained: [], stale: [] });
  });

  it("R-e 글 읽기만 받치는 보호는 실패한다 — 지어낸 새 위반 1건", () => {
    const made: Record<string, Protection> = {
      made: { what: "x", fileTool: "none", shell: [GATE] },
    };
    const result = checkLedger(made);
    expect(result.unexplained).toHaveLength(SANDBOX_BACKENDS.length);
    expect(result.stale).toEqual([]);
    const oneBackend: Record<string, Protection> = {
      made: {
        what: "x",
        fileTool: "none",
        shell: [{ layer: "kernel-rule", rule: "shell-proc-write" }, GATE],
      },
    };
    expect(checkLedger(oneBackend)).toEqual({ unexplained: [{ id: "made", backend: "linux-bwrap" }], stale: [] });
  });

  it("R-d 낡은 예외는 실패한다 — 두 커널이 거부하는 규칙에 예외를 달면 1건", () => {
    const made: Record<string, Protection> = {
      made: {
        what: "x",
        fileTool: "none",
        shell: [{ layer: "kernel-rule", rule: "read-denied" }, GATE],
        stringOnly: { backends: ["linux-bwrap"], reason: "r", decision: "d" },
      },
    };
    expect(checkLedger(made)).toEqual({ unexplained: [], stale: [{ id: "made", backend: "linux-bwrap" }] });
  });

  it("R-e 예외마다 이유와 결정 출처가 있다", () => {
    const exceptions = Object.entries(PROTECTIONS).filter(([, p]) => p.stringOnly !== undefined);
    expect(exceptions.map(([id]) => id).sort()).toEqual([
      "disk-device-write-opened",
      "download-and-run",
      "fork-bomb",
      "format-or-shutdown",
      "repo-doc-content",
      "shell-proc-write",
      "third-party-outside",
      "web-address-after-web-text",
      "writable-area-command",
    ]);
    for (const [, p] of exceptions) {
      expect(p.stringOnly?.backends.length).toBeGreaterThan(0);
      expect(p.stringOnly?.reason.trim()).not.toBe("");
      expect(p.stringOnly?.decision.trim()).not.toBe("");
    }
    expect(PROTECTIONS["third-party-outside"].stringOnly?.decision).toMatch(/T-1109 user decision 4/);
    expect(PROTECTIONS["shell-proc-write"].stringOnly?.decision).toMatch(/T-1109 user decision 5/);
  });

  it("R-c hard 규칙 15개가 모두 원장에 있고 free/ask 규칙은 없다", () => {
    expect(Object.keys(PATH_RULE_PROTECTIONS).sort()).toEqual([...HARD_RULES].sort());
    for (const rule of OPEN_RULES) expect(Object.keys(PROTECTIONS)).not.toContain(rule);
    const { "read-denied": dropped, ...rest } = PATH_RULE_PROTECTIONS;
    // @ts-expect-error — a ledger missing one hard rule does not compile.
    const missing: Record<GuardedPathRule, Protection> = rest;
    expect([dropped, missing]).toHaveLength(2);
  });

  it("R-b 커널 층은 KERNEL_CAPABILITIES 에서 끌어 온다", () => {
    for (const backend of SANDBOX_BACKENDS) {
      const caps = KERNEL_CAPABILITIES[backend];
      for (const rule of HARD_RULES) {
        const holds = layerHoldsOn({ layer: "kernel-rule", rule: rule as GuardedPathRule }, backend);
        expect(holds, `${backend} ${rule}`).toBe(caps.enforcedRules.has(rule as GuardedPathRule));
      }
      expect(layerHoldsOn({ layer: "kernel-pin", target: "folder" }, backend)).toBe(true);
      expect(layerHoldsOn({ layer: "kernel-pin", target: "file" }, backend)).toBe(caps.unlinkDenyOnFiles);
      expect(layerHoldsOn({ layer: "kernel-write-roots" }, backend)).toBe(true);
      for (const fact of ["privilegeRaise", "diskNodeWrite"] as const) {
        expect(layerHoldsOn({ layer: "kernel-fact", fact }, backend), `${backend} ${fact}`).toBe(caps[fact] !== undefined);
      }
    }
    // A path rule row's kernel layer is its own rule — never a hand-written per-backend value.
    for (const [rule, p] of Object.entries(PATH_RULE_PROTECTIONS)) {
      if (p.shell === "unreachable") continue;
      for (const layer of p.shell) if (layer.layer === "kernel-rule") expect(layer.rule).toBe(rule);
    }
    // That the source writes no backend name outside an exception's `backends` is a source scan, so it lives in
    // `test/tooling/core/security/protection-ledger.test.ts` (T-1599).
  });

  it("R-a 커널 아닌 층은 받치는 모듈의 export 심볼을 가리킨다", async () => {
    const sources = Object.values(PROTECTIONS).flatMap((p) => [
      ...(p.fileTool === "none" ? [] : [p.fileTool]),
      ...(p.shell === "unreachable"
        ? []
        : p.shell.flatMap((layer) =>
            layer.layer === "after-command" || layer.layer === "on-load" || layer.layer === "string-reading" ? [layer] : [],
          )),
    ]);
    expect(sources.length).toBeGreaterThan(0);
    for (const { module, symbol } of sources) {
      const loaded = (await import(path.join(SRC, module.replace(/\.ts$/, ".js")))) as Record<string, unknown>;
      expect(loaded[symbol], `${module} ${symbol}`).toBeDefined();
    }
  });

  it("T-1753 R-a 승인이 덮는 핵심 경로 삭제는 두 커널에서 고정 층이 받치고 예외가 없다", () => {
    const granted = OTHER_PROTECTIONS["critical-removal-granted"];
    expect(granted.shell).toContainEqual({ layer: "kernel-pin", target: "folder" });
    expect(stringOnlyBackends(granted)).toEqual([]);
    expect(granted.stringOnly).toBeUndefined();
  });

  it("PM-04 밖 쓰기는 모든 백엔드에서 커널 쓰기 뿌리 층이 받친다", () => {
    const outside = OTHER_PROTECTIONS["outside-write"];
    expect(stringOnlyBackends(outside)).toEqual([]);
    expect(outside.shell).toContainEqual({ layer: "kernel-write-roots" });
    expect(outside.stringOnly).toBeUndefined();
  });

  it("PM-06 봉인 규칙은 셸에서 글 읽기뿐이 아니다", () => {
    for (const rule of ["read-denied", "write-sealed", "write-covers-sealed", "write-carved-out"] as const) {
      expect(stringOnlyBackends(PATH_RULE_PROTECTIONS[rule]), rule).toEqual([]);
    }
    expect(PATH_RULE_PROTECTIONS["gateway-process-path"].shell).toBe("unreachable");
  });

  it("PM-12 third-party-outside 예외는 밖 읽기 한계로 적히고 밖 쓰기에는 예외가 없다", () => {
    expect(PATH_RULE_PROTECTIONS["third-party-outside"].what).toMatch(/^reading outside/);
    // The others are a shell's own /proc, the dangerous commands, the repo docs' content and the
    // web address in a command (PM-33) — never an unapproved
    // write outside (PM-04).
    const others = Object.entries(PROTECTIONS)
      .filter(([id, p]) => p.stringOnly !== undefined && id !== "third-party-outside")
      .map(([id]) => id)
      .sort();
    expect(others).toEqual([
      "disk-device-write-opened",
      "download-and-run",
      "fork-bomb",
      "format-or-shutdown",
      "repo-doc-content",
      "shell-proc-write",
      "web-address-after-web-text",
      "writable-area-command",
    ]);
    expect(OTHER_PROTECTIONS["outside-write"].stringOnly).toBeUndefined();
  });

  it("WM-03 뼈대 삭제·이동과 archive 안 삭제는 명령 뒤 확인 층이 받친다", () => {
    for (const id of ["skeleton-removal", "archive-content-deletion"] as const) {
      const p = OTHER_PROTECTIONS[id];
      expect(stringOnlyBackends(p), id).toEqual([]);
      expect(p.shell === "unreachable" ? [] : p.shell.map((l) => l.layer)).toContain("after-command");
    }
  });

  it("WM-03 archive 파일은 move_file 로만 꺼낸다고 적혀 있다 (T-1771)", () => {
    expect(OTHER_PROTECTIONS["archive-content-deletion"].what).toContain("move_file");
  });
});

describe("T-1770 위험 명령과 내용 보호", () => {
  it.each(COMMAND_EXCEPTIONS)("%s 예외는 사용자 결정 %s 를 들고, 재거나 재지 않은 것을 이유에 적는다", (id, decision, words) => {
    const exception = OTHER_PROTECTIONS[id].stringOnly;
    expect(exception?.decision).toMatch(new RegExp(`T-1770.*\\b${decision}\\b`));
    const reason = exception?.reason.toLowerCase() ?? "";
    for (const word of words) expect(reason, word).toContain(word);
  });

  it("PM-14 권한 상승과 디스크 장치는 잰 커널 사실이 받치고, 열린 장치는 커널 층이 없다", () => {
    for (const id of KERNEL_BACKED_COMMANDS) {
      const p = OTHER_PROTECTIONS[id];
      expect(p.shell === "unreachable" ? [] : p.shell.map((l) => l.layer), id).toContain("kernel-fact");
      expect(p.stringOnly, id).toBeUndefined();
      expect(stringOnlyBackends(p), id).toEqual([]);
    }
    expect(OTHER_PROTECTIONS["disk-device-write"].what).toMatch(/bypass/);
    expect(OTHER_PROTECTIONS["disk-device-write"].what).toMatch(/approv/);
    const opened = OTHER_PROTECTIONS["disk-device-write-opened"].shell;
    expect(opened === "unreachable" ? [] : opened.map((l) => l.layer)).toEqual(["string-reading"]);
  });

  it("위험 명령 일곱 항목은 셸이 하는 일이라 파일 도구 층이 없다", () => {
    for (const id of [...KERNEL_BACKED_COMMANDS, ...COMMAND_EXCEPTIONS.map(([id]) => id)]) {
      expect(OTHER_PROTECTIONS[id].fileTool, id).toBe("none");
    }
  });

  it("T-1803 저장소 문서 내용은 두 경로 모두 주입 쓰기 점검이 받치고, 셸은 글 읽기뿐이라 두 백엔드 예외다", () => {
    const p = OTHER_PROTECTIONS["repo-doc-content"];
    expect(p.what).toContain("CLAUDE.md");
    expect(p.what).toContain("AGENTS.md");
    expect(p.fileTool).toMatchObject({ symbol: "InjectionWritePolicy" });
    expect(p.shell).toEqual([expect.objectContaining({ layer: "string-reading", symbol: "InjectionWritePolicy" })]);
    expect([...stringOnlyBackends(p)].sort()).toEqual(["linux-bwrap", "macos-seatbelt"]);
    expect([...(p.stringOnly?.backends ?? [])].sort()).toEqual(["linux-bwrap", "macos-seatbelt"]);
    expect(p.stringOnly?.decision).toContain("T-1803");
    expect(p.stringOnly?.decision).toContain("D18");
    expect(p.stringOnly?.reason).toContain("REPO_DOC_RE");
  });

  it("관리 파일 내용은 명령 뒤 감시가, 스킬 파일 내용은 로더 검사가 받친다", () => {
    const managed = OTHER_PROTECTIONS["managed-file-content"];
    expect(managed.fileTool).toMatchObject({ symbol: "InjectionWritePolicy" });
    expect(managed.shell).toEqual([
      expect.objectContaining({ layer: "after-command", symbol: "createWriteGuardRecorder" }),
      expect.objectContaining({ layer: "string-reading", symbol: "InjectionWritePolicy" }),
    ]);
    const skill = OTHER_PROTECTIONS["skill-file-content"];
    expect(skill.shell).toContainEqual(expect.objectContaining({ layer: "on-load", symbol: "evaluateSkillContent" }));
    for (const p of [managed, skill]) {
      expect(stringOnlyBackends(p)).toEqual([]);
      expect(p.stringOnly).toBeUndefined();
    }
  });
});
