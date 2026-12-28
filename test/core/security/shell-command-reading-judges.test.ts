/**
 * 공유 명령 해석으로 옮긴 판정기들 — 개별 케이스 (T-1584, run 20261126_t1584-shell-reading §5).
 *
 * 격자로 본 칸은 판정표(`test/app/security/shell-command-readings.test.ts`)가 지킨다. 여기는 격자 밖에서 설계가 약속한 것:
 * 통과 쪽은 넓어지지 않는다(링크 대상 면제·읽기 추정·셸 위치), 기존 과읽기 칸은 남는다, 개인층은 사유만 바뀐다.
 */
import { describe, expect, it } from "vitest";
import { READONLY_COMMANDS } from "../../../src/adapters/tools/bash/permission-gate.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../src/app/security/policies/personal-layer-policies.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import { followProbeShell } from "../../../src/core/cron/probe-shell-position.js";
import { classifySkeletonRemoval } from "../../../src/core/projects/workspace-rules.js";
import { findCriticalRemoval } from "../../../src/core/security/critical-removal.js";
import { guessBashMode, listLiteralPaths, listRemovalTargets } from "../../../src/core/security/path-escape.js";
import { classifyProtectedMutation } from "../../../src/core/security/protected-paths.js";
import { commandMutates } from "../../../src/core/security/shell-mutation.js";
import { shellWebAddresses } from "../../../src/core/security/shell-web-addresses.js";
import { listWriteTargets } from "../../../src/core/security/shell-write-targets.js";

const H = { homeDir: "/h" };

describe("T-1584 핵심 폴더 보호 (K5)", () => {
  it("K5 mv -t 대상 규칙은 그대로 — 안으로 옮기기는 통과, -t 가 치명 폴더를 원본으로 만들지 않는다", () => {
    expect(findCriticalRemoval("mv -t ~/Documents a", "/Users/u", (p) => p)).toBe(false);
    expect(findCriticalRemoval("nice mv -t ~/Documents a", "/Users/u", (p) => p)).toBe(false);
  });
});

describe("T-1584 뼈대 보호", () => {
  it.each(["trash todo.md", "shred memory/a.md", "nice mv memory/a.md archive/"])(
    "WM-03 W1~W3 trash·shred·nice mv 로 뼈대 이동·삭제 → 거부: %s",
    (command) => {
      expect(classifySkeletonRemoval(command)).not.toBeNull();
    },
  );

  it("WM-03 내용 고치기는 막지 않는다", () => {
    expect(classifySkeletonRemoval("echo x >> todo.md")).toBeNull();
  });

  it.each(["x-sudo rm todo.md", "find . -exec rm todo.md ;", "X=/bin/rm $X todo.md", "$(true)nohup rm todo.md"])(
    "W4 기존 과읽기 칸은 남는다: %s",
    (command) => {
      expect(classifySkeletonRemoval(command)).toBe("reserved");
    },
  );
});

describe("T-1584 삭제 피연산자 — 링크 대상 면제는 넓어지지 않는다", () => {
  it("E1 sudo·env·command 뒤는 지금처럼 면제", () => {
    for (const command of ["sudo rm /o/lnk", "env rm /o/lnk", "command rm /o/lnk", "FOO=1 rm -f /o/lnk"]) {
      expect(listRemovalTargets(command, { ...H, entryOnly: true }), command).toEqual(["/o/lnk"]);
    }
  });

  it.each(["nohup rm /o/lnk", "if true; then rm /o/lnk; fi", "nice rm /o/lnk", "xargs rm /o/lnk", "sudo -u bob rm /o/lnk"])(
    "E2 E3 그 밖의 감싼 rm 은 피연산자로 읽히되 면제는 없다: %s",
    (command) => {
      expect(listRemovalTargets(command, H)).toEqual(["/o/lnk"]);
      expect(listRemovalTargets(command, { ...H, entryOnly: true })).toEqual([]);
      expect(listRemovalTargets(command, { ...H, followingOnly: true })).toEqual([]);
    },
  );

  it("E3 링크를 따라가는 피연산자만 following", () => {
    expect(listRemovalTargets("shred /o/lnk", { ...H, followingOnly: true })).toEqual(["/o/lnk"]);
    expect(listRemovalTargets("nohup rm -r /o/lnk/", { ...H, followingOnly: true })).toEqual(["/o/lnk"]);
    expect(listRemovalTargets("rm /o/lnk", { ...H, followingOnly: true })).toEqual([]);
  });
});

describe("T-1584 읽기 전용 추정 — 좁게 통과", () => {
  it.each([
    ['echo "a; rm b"', "write"],
    ["cat a", "read"],
    ['find . -de""lete', "write"],
    ["find . $X", "write"],
    ["find . -name x", "read"],
    ["nice cat a", "write"],
    ["sudo ls", "write"],
  ] as const)("E4 %s → %s (전과 같다)", (command, mode) => {
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe(mode);
  });

  it("E5 호출자 목록에 있어도 어휘표가 read 로 부르지 않으면 read 가 아니다", () => {
    expect(guessBashMode("rm a", new Set(["rm"]))).toBe("write");
    expect(guessBashMode("frob a", new Set(["frob"]))).toBe("write");
  });
});

describe("T-1584 변경 신호", () => {
  it.each([
    ["git rm memory.md", true],
    ["x-rm a", true],
    ["rmdir a", true],
    ["unlink a", true],
    ["shred a", true],
    ["trash a", true],
    ["rmdirx a", false],
    ["trashcan a", false],
    ["cat a", false],
  ] as const)("M1~M6 %s → %s", (command, mutates) => {
    expect(commandMutates(command)).toBe(mutates);
  });
});

describe("T-1584 보호 집합 — 새로 거부되는 것", () => {
  it("P3 rmdir·trash 와 보호 이름이 한 명령에 있으면 거부(어느 낱말 자리든)", () => {
    expect(classifyProtectedMutation("rmdir config/hooks")).toBe("hooks");
    expect(classifyProtectedMutation("grep trash sponge.config.json")).toBe("config");
  });
});

describe("T-1584 개인층 — 거부·통과는 그대로, 사유만", () => {
  const P = "/home/u/.sponge/projects/acme";
  const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
  const read = new PersonalReadPolicy();
  const write = new PersonalWritePolicy();
  const layerOf = (command: string): "personal-read" | "personal-write" | "none" => {
    const context: PolicyContext = {
      toolName: "bash",
      command,
      channelId: "project:acme:cron:job",
      channelType: "cli",
      isOwner: true,
      sessionTrust: CRON,
    };
    if (read.check(context) === "deny") return "personal-read";
    if (write.check(context) === "deny") return "personal-write";
    return "none";
  };

  it("PM-25 P1 trash·unlink 로 개인층 파일을 지우면 거부, 사유는 쓰기", () => {
    expect(layerOf(`trash ${P}/memory.md`)).toBe("personal-write");
    expect(layerOf(`unlink ${P}/memory/2026-10-17.md`)).toBe("personal-write");
  });

  it("P2 상대 경로 grep 은 그대로 통과", () => {
    expect(layerOf("grep unlink memory.md")).toBe("none");
    expect(layerOf("grep rm memory.md")).toBe("none");
  });

  it("P2 읽기에 tee 가 섞여도 읽기 사유(T-199 B3 와 같다)", () => {
    expect(layerOf(`cat ${P}/memory.md | tee /tmp/x`)).toBe("personal-read");
    expect(layerOf(`sudo tee ${P}/memory.md`)).toBe("personal-write");
  });
});

describe("T-1584 사전 점검 셸 위치", () => {
  it("S1 감싼 tee 의 상대 피연산자도 쓰기 대상", () => {
    expect(followProbeShell("sudo tee out.txt", "/p").writeTargets).toEqual(["/p/out.txt"]);
    expect(followProbeShell("if true; then tee -a out.txt; fi", "/p").writeTargets).toEqual(["/p/out.txt"]);
  });

  it("S2 맨 tee 는 전과 같다", () => {
    expect(followProbeShell("tee out.txt", "/p").writeTargets).toEqual(["/p/out.txt"]);
  });

  it("S3 감싼 cd 는 위치를 옮기지 않는다(전과 같다)", () => {
    expect(followProbeShell("sudo cd /etc", "/p").cwd).toBe("/p");
    expect(followProbeShell("builtin cd /etc && echo x > a", "/p")).toEqual({ writeTargets: ["/p/a"], cwd: "/p" });
  });
});

describe("T-1658 env -S 뒤의 낱말은 명령 자리 — 맨 env 와 같은 답", () => {
  const U = "/Users/u";
  const critical = (command: string) => findCriticalRemoval(command, U, (p) => p);
  const targets = (command: string) => listRemovalTargets(command, { homeDir: U });

  it.each(["mv ~/Documents /tmp/x", "rm -rf ~/Documents"])(
    "D1·D2 핵심 폴더 보호 — env -S·env -i -S %s 는 맨 env 와 같이 막는다",
    (command) => {
      expect(critical(`env ${command}`)).toBe(true);
      expect(critical(`env -S ${command}`)).toEqual(critical(`env ${command}`));
      expect(critical(`env -i -S ${command}`)).toEqual(critical(`env ${command}`));
    },
  );

  it.each(["env -S", "env -i -S"])("D3 삭제 피연산자 — %s rm 의 목록이 맨 env 와 같다", (prefix) => {
    const bare = targets("env rm -rf /tmp/a /tmp/b");
    expect(bare).toEqual(expect.arrayContaining(["/tmp/a", "/tmp/b"]));
    expect(targets(`${prefix} rm -rf /tmp/a /tmp/b`)).toEqual(bare);
  });

  it.each(["echo hi", "ls ~/Documents"])("D4 이동·삭제가 아닌 명령은 새로 막지 않는다 — env -S %s", (command) => {
    expect(critical(`env -S ${command}`)).toBe(false);
    expect(critical(`env -S ${command}`)).toEqual(critical(`env ${command}`));
  });

  it("PM-12 env -S 따옴표 한 낱말은 bash -c 와 같은 한계", () => {
    expect(critical("env -S 'mv ~/Documents /tmp/x'")).toEqual(critical("bash -c 'mv ~/Documents /tmp/x'"));
  });
});

describe("T-1659 어휘표에 더한 감싸는 낱말 — 막는 쪽만 늘어난다", () => {
  const U = "/Users/u";
  const critical = (command: string) => findCriticalRemoval(command, U, (p) => p);
  const PREFIXES = ["timeout 5", "setsid", "stdbuf -o0", "ionice -c3", "flock /tmp/l", "caffeinate", "arch -arm64"];

  it.each(PREFIXES.flatMap((prefix) => [`${prefix} mv ~/Documents /tmp/x`, `${prefix} rm -rf ~/Documents`]))(
    "T-1659 J1 핵심 폴더 보호 — 스펙 근거 표의 칸이 막음으로: %s",
    (command) => {
      expect(critical(command)).toBe(true);
    },
  );

  it("T-1659 J2 불확실하면 목적지를 고르지 않는다 — 확실하면 맨 mv 와 같다", () => {
    expect(critical("stdbuf -o0 mv /tmp/a ~/Documents")).toBe(true);
    expect(critical("arch -arm64 mv /tmp/a ~/Documents")).toBe(true);
    expect(critical("timeout 5 mv /tmp/a ~/Documents")).toEqual(critical("mv /tmp/a ~/Documents"));
    expect(critical("flock /tmp/l mv /tmp/a ~/Documents")).toEqual(critical("mv /tmp/a ~/Documents"));
    expect(critical("timeout 5 mv -t ~/Documents a")).toEqual(critical("mv -t ~/Documents a"));
  });

  it.each(PREFIXES)("T-1659 J3 삭제 피연산자에 위치 인자가 들지 않는다 — %s rm", (prefix) => {
    const bare = listRemovalTargets("rm -rf /tmp/a /tmp/b", { homeDir: U });
    expect(listRemovalTargets(`${prefix} rm -rf /tmp/a /tmp/b`, { homeDir: U })).toEqual(bare);
  });

  it.each(PREFIXES)("T-1659 J4 링크 대상 면제는 넓어지지 않는다 — %s rm", (prefix) => {
    const command = `${prefix} rm /o/lnk`;
    expect(listRemovalTargets(command, H)).toEqual(["/o/lnk"]);
    expect(listRemovalTargets(command, { ...H, entryOnly: true })).toEqual([]);
    expect(listRemovalTargets(command, { ...H, followingOnly: true })).toEqual([]);
  });

  it.each(PREFIXES)("T-1659 J5 읽기 전용 추정은 넓어지지 않는다 — %s cat a", (prefix) => {
    expect(guessBashMode(`${prefix} cat a`, READONLY_COMMANDS)).toBe("write");
  });

  it("PM-12 T-1659 J6 flock -c 따옴표 한 낱말은 env -S·bash -c 와 같은 한계", () => {
    const quoted = critical("flock /tmp/l -c 'mv ~/Documents /tmp/x'");
    expect(quoted).toEqual(critical("bash -c 'mv ~/Documents /tmp/x'"));
    expect(quoted).toEqual(critical("env -S 'mv ~/Documents /tmp/x'"));
  });

  it("T-1659 J7 뼈대 보호·사전 점검 셸 위치", () => {
    expect(classifySkeletonRemoval("timeout 5 rm todo.md")).toBe("reserved");
    expect(classifySkeletonRemoval("flock /tmp/l mv todo.md /tmp/x")).toBe("reserved");
    expect(followProbeShell("timeout 5 tee out.txt", "/p").writeTargets).toEqual(["/p/out.txt"]);
    expect(followProbeShell("flock /tmp/l tee out.txt", "/p").writeTargets).toEqual(["/p/out.txt"]);
  });

  it("T-1659 J9 변수 위치 인자 뒤의 이동·삭제도 막고, 삭제 대상에 그 변수가 들지 않는다", () => {
    expect(critical('flock "$L" mv ~/Documents /tmp/x')).toBe(true);
    expect(critical("timeout $T rm -rf ~/Documents")).toBe(true);
    const bare = listRemovalTargets("rm -rf /tmp/a", { homeDir: U });
    expect(listRemovalTargets('flock "$L" rm -rf /tmp/a', { homeDir: U })).toEqual(bare);
    expect(listRemovalTargets("timeout $T rm -rf /tmp/a", { homeDir: U })).toEqual(bare);
  });

  it("T-1659 J8 이동·삭제가 아닌 명령은 새로 막지 않는다", () => {
    expect(critical("timeout 5 ls ~/Documents")).toBe(false);
    expect(critical("flock /tmp/l echo hi")).toBe(false);
  });
});

/** run 20261127_bundle-d1 §5 S·B — 어휘표 한 줄·술어 하나가 변경 신호와 읽기 추정에 함께 닿는다 (T-1705·T-1706). */
describe("T-1705·T-1706 변경 신호·읽기 추정", () => {
  it.each(["sed --in-place s/a/b/ sponge.config.json", "sed --in-place=.bak s/a/b/ f", "sed --in s/a/b/ f"])(
    "T-1705 S1~S3 %j 는 sed -i 와 같이 변경",
    (command) => {
      expect(commandMutates(command)).toBe(true);
      expect(commandMutates(command)).toBe(commandMutates("sed -i s/a/b/ f"));
    },
  );

  it.each(["sed --quiet p f", "sed --expression=p f", "sed --in-placex p f"])("T-1705 S6 %j 는 변경 아님", (command) => {
    expect(commandMutates(command)).toBe(false);
  });

  it("T-1706 B1 find /i/docs {-delete,} 는 변경이고 읽기가 아니다", () => {
    expect(commandMutates("find /i/docs {-delete,}")).toBe(true);
    expect(guessBashMode("find /i/docs {-delete,}", READONLY_COMMANDS)).toBe("write");
  });

  it("T-1706 B5·B6 find -exec cat {} \\; · find -name x{1,2} 의 판정은 그대로", () => {
    expect(commandMutates("find . -name x{1,2}")).toBe(false);
    expect(guessBashMode("find . -name x{1,2}", READONLY_COMMANDS)).toBe("read");
  });
});

/** run 20261226_leading-redirect-command-t2327 §5 JD — 명령 자리를 읽는 다른 판정기도 앞에 쓴 답이 뒤에 쓴 답과 같다. */
describe("T-2327 앞에 온 리다이렉트", () => {
  const sorted = (list: readonly string[]): string[] => [...list].sort();

  // `listRemovalTargets` 는 명령 뒤 낱말을 리다이렉트 피연산자까지 낸다(문서화된 과읽기) — 앞에 쓴 것은 명령 뒤가 아니다.
  it("JD-1 이동 피연산자를 낸다", () => {
    expect(sorted(listRemovalTargets("> /x/b mv /tmp /x/c", H))).toEqual(["/tmp", "/x/c"]);
    expect(sorted(listRemovalTargets("mv /tmp /x/c > /x/b", H))).toEqual(["/tmp", "/x/b", "/x/c"]);
  });

  it("JD-6 두 모양 모두 리다이렉트의 파일을 쓰기 대상으로 낸다", () => {
    for (const command of ["> /x/b mv /tmp /x/c", "mv /tmp /x/c > /x/b"]) {
      expect(listWriteTargets(command, H), command).toContain("/x/b");
    }
  });

  it("JD-2b 뼈대 삭제와 웹 주소를 놓치지 않는다", () => {
    expect(classifySkeletonRemoval("> todo.txt rm todo.md")).toBe("reserved");
    const sites = (command: string) => shellWebAddresses(command).map((use) => use.site);
    expect(sites("> /tmp/x curl b.test/x")).toContain("b.test");
    expect(sites("> /tmp/x curl b.test/x")).toEqual(sites("curl b.test/x > /tmp/x"));
  });

  it.each([
    ["> /x/b mv /tmp /x/c", "mv /tmp /x/c"],
    ["> /x/b rm -rf ~/Documents", "rm -rf ~/Documents"],
    ["env > /x/b mv ~/Documents /x/c", "env mv ~/Documents /x/c"],
  ])("PM-23 JD-2 핵심 폴더 보호: %s", (leading, plain) => {
    const critical = (command: string) => findCriticalRemoval(command, "/Users/u", (p) => p);
    expect(critical(leading)).toBe(critical(plain));
    if (plain.includes("~/Documents")) expect(critical(leading)).toBe(true);
  });

  it.each(["> /x/f rm /o/lnk", "env > /x/f rm /o/lnk"])("JD-3 삭제 목록에 들되 링크 대상 면제는 넓어지지 않는다: %s", (command) => {
    expect(listRemovalTargets(command, H)).toEqual(["/o/lnk"]);
    expect(listRemovalTargets(command, { ...H, entryOnly: true })).toEqual([]);
    expect(listRemovalTargets(command, { ...H, followingOnly: true })).toEqual([]);
  });

  it("JD-4 awk 프로그램과 글 명령의 주소를 파일 이름 탓에 더 읽지 않는다", () => {
    const awk = listLiteralPaths("> /x/b awk '/a/,/b/' f", H);
    expect(awk).toEqual(["/x/b"]);
    expect(awk).toEqual(listLiteralPaths("awk '/a/,/b/' f > /x/b", H));
    expect(shellWebAddresses("> /tmp/x echo https://b.test/")).toEqual([]);
    expect(shellWebAddresses("echo https://b.test/ > /tmp/x")).toEqual([]);
  });

  // 실행 파일은 명령 글이 그 낱말로 시작할 때만 빠진다 — 묻지 않게 하는 것은 `listExecutedPaths` 다(EX-3·GT-7).
  it("JD-5 경로 목록은 명령 글의 맨 앞에 선 실행 파일만 뺀다", () => {
    expect(sorted(listLiteralPaths("> /x/b /usr/bin/ls /x/a", H))).toEqual(["/usr/bin/ls", "/x/a", "/x/b"]);
    expect(sorted(listLiteralPaths("/usr/bin/ls /x/a > /x/b", H))).toEqual(["/x/a", "/x/b"]);
  });
});
