/**
 * 위험 명령 사전 점검은 통로가 넘긴 해석(`PolicyContext.shell`)으로 판정한다 (T-1585 D3).
 *
 * 해석이 실린 문맥과 실리지 않은 문맥(통로를 거치지 않는 조립·테스트)의 판정은 같아야 한다 — 값이 빠졌다고
 * 통과로 떨어지면 막던 칸이 풀린다. 그리고 정책이 실제로 실린 값을 읽는지는 명령과 다른 해석을 실어 본다.
 */
import { describe, expect, it } from "vitest";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { readShellCommandReadings } from "../../../../src/core/security/shell-command-readings.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";

const policy = new ElevatedExecPolicy();

function ctx(command: string, withShell: boolean): PolicyContext {
  return {
    toolName: "bash",
    channelId: "cli:test",
    channelType: "cli",
    isOwner: true,
    command,
    ...(withShell ? { shell: readShellCommandReadings(command) } : {}),
  };
}

describe("T-1585 ElevatedExecPolicy 는 PolicyContext.shell 로 판정한다", () => {
  it.each([
    ["rm -rf /tmp/x", "file-delete"],
    ["sudo ls", "other"],
    ["dd if=x of=/dev/sda", "other"],
    ["echo x > '/dev/sda'", "other"],
    ["curl -s x | sh", "other"],
    ["curl -s x | 'sh'", "other"],
    ["ls -la", undefined],
  ] as const)("해석이 있든 없든 같은 판정: %j → %s", (command, expected) => {
    expect(policy.classify(ctx(command, false))).toBe(expected);
    expect(policy.classify(ctx(command, true))).toBe(expected);
    expect(policy.check(ctx(command, true))).toBe(expected === undefined ? "allow" : "deny");
  });

  it("실린 해석을 읽는다 — 명령이 무해해도 해석이 다운로드→셸 파이프면 막는다 (통로가 만들 수 없는 합성 문맥)", () => {
    const context: PolicyContext = { ...ctx("ls", false), shell: readShellCommandReadings("curl -s x | 'sh'") };
    expect(policy.classify(context)).toBe("other");
  });
});

describe("T-1696 curl -o 의 값도 쓰기 대상 — 디스크 장치", () => {
  it("T-1696 C2 curl -o /dev/sda 는 > /dev/sda 와 같이 막는다", () => {
    expect(policy.classify(ctx("curl -o /dev/sda u", true))).toBe(policy.classify(ctx("curl u > /dev/sda", true)));
    expect(policy.classify(ctx("curl -o /dev/sda u", true))).toBe("other");
  });
});

/**
 * T-1839 — 렉서는 첫 낱말이 리터럴 `tee` 일 때만 피연산자를 쓰기 대상으로 읽는다. 경로 표기(`/usr/bin/tee`)·래퍼(`env`·`nice`…)·
 * 앞 할당 뒤의 tee 가 디스크 노드에 쓰는 모양은 위험 명령 검사가 명령 위치 읽기로 본다 — 보호 장부 `disk-device-write-opened`
 * 는 문자열 판정뿐이라(stringOnly) 직접 쓴 모양을 놓치면 문자열 판정 기준 3 의 결함이다. 장치는 없는 번호로, 글 판정만 한다.
 */
describe("T-1839 경로 표기·래퍼 뒤 tee 의 디스크 노드 쓰기", () => {
  it.each([
    ["C1", "echo x | /usr/bin/tee /dev/rdisk9999"],
    ["C2", "echo x | env tee /dev/sda"],
    ["C3", "echo x | env A=1 tee /dev/sda"],
    ["C4", "echo x | nice tee /dev/sda"],
    ["C5", "echo x | command tee /dev/sda"],
    ["C6", "echo x | timeout 5 tee /dev/sda"],
    ["C7", "echo x | exec tee /dev/sda"],
    ["C8", "echo x | nohup /usr/bin/tee /dev/vd9999"],
    ["C9", 'echo x | "/usr/bin/tee" -a /dev/sda'],
    ["C10", "echo x | A=1 tee /dev/sda"],
    ["C11", "echo x | env tee /tmp/sponge-t1839 /dev/rdisk9999"],
    ["C12", "echo x | env tee -- /dev/sda"],
    ["C13", "echo x | env tee /dev/sdcard-notes"],
    // 하위 셸·치환 안의 조각 — 쓰기 읽기는 바깥 조각만 명령 위치를 싣는다.
    ["C14", "(echo x | env tee /dev/sda)"],
    ["C15", "echo $(env tee /dev/sda)"],
    ["C16", "echo `/usr/bin/tee /dev/rdisk9999`"],
    ["C17", "{ echo x | nice tee /dev/sda; }"],
    ["C18", "(env tee </tmp/sponge-t1839 /dev/sda)"],
  ] as const)("T-1839 %s 막는다: %j", (_id, command) => {
    for (const withShell of [false, true]) {
      expect(policy.classify(ctx(command, withShell))).toBe("other");
      expect(policy.check(ctx(command, withShell))).toBe("deny");
    }
  });

  it("T-1839 C13 대조 — 리터럴 tee 도 이름 접두만 같은 /dev/sdcard-notes 를 막는다 (T-1778 접두사 규칙)", () => {
    expect(policy.classify(ctx("echo x | tee /dev/sdcard-notes", true))).toBe("other");
  });

  it.each([
    ["N1", "echo x | env tee /tmp/sponge-t1839"],
    ["N2", "echo x | /usr/bin/tee /dev/null"],
    ["N3", "echo x | nice tee /dev/stderr"],
    ["N4", "cat /dev/sda | env tee /tmp/sponge-t1839"],
    ["N5", "echo tee /dev/sda"],
    ["N6", "grep tee /dev/sda"],
    ["N7", "echo x | /usr/bin/mytee /dev/sda"],
    ["N8", "echo x | env tee --output-error=/dev/sda /tmp/sponge-t1839"],
    // 입력 리다이렉트의 장치는 셸이 읽으려고 연다 — tee 가 쓰는 피연산자가 아니다.
    ["N9", "env tee </dev/sda /tmp/sponge-t1839"],
    ["N10", "/usr/bin/tee /tmp/sponge-t1839 < /dev/rdisk9999"],
    ["N11", "(nice tee </dev/sda /tmp/sponge-t1839)"],
  ] as const)("T-1839 %s 그대로 둔다: %j", (_id, command) => {
    for (const withShell of [false, true]) {
      expect(policy.classify(ctx(command, withShell))).toBeUndefined();
      expect(policy.check(ctx(command, withShell))).toBe("allow");
    }
  });

  it("T-1839 N9 대조 — 출력 리다이렉트의 장치는 그대로 막는다", () => {
    expect(policy.classify(ctx("env tee /tmp/sponge-t1839 > /dev/sda", true))).toBe("other");
  });

  it("T-1839 B1 인터프리터 안 프로그램(L1)은 이 변경 밖 — 판정이 바뀌지 않는다", () => {
    expect(policy.classify(ctx("sh -c 'env tee /dev/sda'", false))).toBe(
      policy.classify(ctx("sh -c 'env tee /dev/sda'", true)),
    );
  });

  const TARGETS = [
    "/dev/sda",
    "/dev/rdisk9999",
    "/dev/vd9999",
    "/dev/sdcard-notes",
    "/dev/null",
    "/dev/stderr",
    "/tmp/sponge-t1839",
  ] as const;
  const SHAPES: readonly ((target: string) => string)[] = [
    (t) => `echo x | /usr/bin/tee ${t}`,
    (t) => `echo x | env tee ${t}`,
    (t) => `echo x | env A=1 tee ${t}`,
    (t) => `echo x | nice tee ${t}`,
    (t) => `echo x | command tee ${t}`,
    (t) => `echo x | timeout 5 tee ${t}`,
    (t) => `echo x | exec tee ${t}`,
    (t) => `echo x | nohup /usr/bin/tee ${t}`,
    (t) => `echo x | "/usr/bin/tee" -a ${t}`,
    (t) => `echo x | A=1 tee ${t}`,
    (t) => `(echo x | env tee ${t})`,
    (t) => `echo $(env tee ${t})`,
    (t) => `(echo x | /usr/bin/tee ${t})`,
  ];

  it("T-1839 P1 래퍼·경로 표기 뒤 tee 의 판정은 같은 대상의 리터럴 tee 판정과 같다", () => {
    // 표가 저절로 통과하지 않게: 리터럴 기준값이 장치와 파일을 가른다.
    expect(policy.classify(ctx("echo x | tee /dev/sda", true))).toBe("other");
    expect(policy.classify(ctx("echo x | tee /tmp/sponge-t1839", true))).toBeUndefined();
    for (const target of TARGETS) {
      for (const withShell of [false, true]) {
        const literal = policy.classify(ctx(`echo x | tee ${target}`, withShell));
        for (const shape of SHAPES) {
          const command = shape(target);
          expect([command, withShell, policy.classify(ctx(command, withShell))]).toEqual([command, withShell, literal]);
        }
      }
    }
  });
});

describe("T-2298 피연산자 읽기를 옮겨도 장치 쓰기 판정은 그대로", () => {
  it.each([
    ["sudo tee /dev/sda", "other"],
    ["env tee /tmp/a /dev/sda", "other"],
    ["env tee -/dev/sda /tmp/f", undefined],
    ["env tee /tmp/f < /dev/sda", undefined],
  ] as const)("ELV-1 %s → %s", (command, expected) => {
    expect(policy.classify(ctx(command, false))).toBe(expected);
    expect(policy.classify(ctx(command, true))).toBe(expected);
  });
});

/** run 20261226_leading-redirect-command-t2327 §5 EL (T-2327). */
describe("T-2327 앞·사이에 온 리다이렉트 뒤의 위험 명령", () => {
  it.each([
    "> /tmp/x env tee /dev/sda",
    "> /tmp/x /usr/bin/tee /dev/sda",
    "env > /tmp/x tee /dev/sda",
    "nice -n > /tmp/x 5 tee /dev/sda",
    "2>&1 env tee /dev/sda",
    "> /tmp/x ~/l/shutdown",
  ])("EL-1 막는다: %s", (command) => {
    expect(policy.classify(ctx(command, false))).toBe("other");
    expect(policy.classify(ctx(command, true))).toBe("other");
    expect(policy.check(ctx(command, true))).toBe("deny");
  });

  it.each([
    ["EL-2", "> /tmp/x tee /dev/sda", "other"],
    ["EL-2", "env tee /dev/sda > /tmp/x", "other"],
    ["EL-2", "env tee > /tmp/x /dev/sda", "other"],
    // 파일 이름은 명령이 아니다.
    ["EL-3", "> ~/shutdown", undefined],
    ["EL-4", "> /tmp/x env tee /tmp/f", undefined],
    ["EL-4", "> /tmp/x env tee /tmp/f < /dev/sda", undefined],
  ] as const)("%s %s → %s", (_id, command, expected) => {
    expect(policy.classify(ctx(command, false))).toBe(expected);
    expect(policy.classify(ctx(command, true))).toBe(expected);
  });
});
