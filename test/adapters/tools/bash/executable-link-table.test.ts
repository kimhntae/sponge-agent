/**
 * 실행 파일 링크 판정 표 — 진짜 venv 로 잰 명령 46개를 대화·예약 각각 게이트에 묻는다 (명세 PM-04·PM-05·PM-06·PM-23, T-2037).
 * 같은 표를 Homebrew(리눅스는 배포판) 파이썬과 명령줄 도구의 파이썬에 돌린다 — 둘의 판정이 같아야 한다 (T-2046).
 *
 * `opened` 는 T-2037 이 막힘에서 통과로 바꾼 행이다. 이 열이 이 변경이 연 전부이고, 나머지 행의 판정은 그 전과 같다.
 * `left` 는 게이트가 봉인 거부를 커널에 맡기는 행이다 — 실제로 실패하는지는 `executable-link-kernel.test.ts` 가 본다.
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isSystemExecutablePath } from "../../../../src/core/security/system-executables.js";
import { describeKernel } from "../../../helpers/kernel-backend.js";
import { makeExecutableLinkFixture, TRUSTS, type ExecutableLinkFixture } from "../../../helpers/executable-link-fixture.js";

/** 명령줄 도구의 파이썬과 그 본체가 있는 폴더 (T-2046). `/usr/bin/python3` 은 Xcode 를 고른 기계에서 다른 파이썬으로 이어진다. */
const CLT_PYTHON = "/Library/Developer/CommandLineTools/usr/bin/python3";
const FW = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework";
/** 목록에 있는지는 조건에 넣지 않는다 — 넣으면 목록에서 빠졌을 때 실패하지 않고 건너뛴다. */
const hasCltPython = existsSync(CLT_PYTHON);

/** Homebrew·배포판의 파이썬 — 끝이 시스템·Homebrew 폴더 밖이면 이 표의 venv 가 아니다. 명령줄 도구의 것은 따로 돈다. */
const PYTHON = ["/usr/local/bin/python3", "/opt/homebrew/bin/python3", "/usr/bin/python3"].find(
  (p) => existsSync(p) && isSystemExecutablePath(realpathSync(p)) && venvLinksToSystem(p),
);

function venvLinksToSystem(python: string): boolean {
  try {
    const script = "import os,sys;print(os.path.realpath(getattr(sys,'_base_executable',sys.executable)))";
    const base = execFileSync(python, ["-c", script], { encoding: "utf8" }).trim();
    return isSystemExecutablePath(base) && !base.startsWith(`${FW}/`);
  } catch {
    return false; // 파이썬이 돌지 않는 기계 — 표를 건너뛴다.
  }
}

type Expected = "opened" | "passes" | "left" | "asks-home" | "asks-python" | "asks-both";
type Row = readonly [command: string, expected: Expected];

// T = $TMPDIR · Z = 임시 구역 · P = 프로젝트 · H = 홈 · PY = 시스템 파이썬
const ROWS: readonly Row[] = [
  ["$TMPDIR/v/bin/python -V", "opened"],
  ["<Z>/v/bin/python -V", "passes"],
  ['"$TMPDIR/v/bin/python" -V', "opened"],
  ["X=1 <Z>/v/bin/python -V", "opened"],
  ["cd <Z> && <Z>/v/bin/python -V", "opened"],
  ["cd <Z> && v/bin/python -V", "passes"],
  ["<PY> -m venv <Z>/new && <Z>/new/bin/python -V", "passes"],
  ["<PY> -m venv $TMPDIR/v && $TMPDIR/v/bin/python -V", "opened"],
  ["<P>/v/bin/python -V", "passes"],
  ["cd <P> && <P>/v/bin/python -V", "opened"],
  ["cd <P> && v/bin/python -V", "passes"],
  ["<PY> -V", "passes"],
  ["cd <P> && <PY> -V", "opened"],
  [`$TMPDIR/v/bin/python -c 'open("<H>/docs/w1","w").write("x")'`, "opened"],
  [`<Z>/v/bin/python -c 'open("<H>/docs/w2","w").write("x")'`, "passes"],
  [`$TMPDIR/v/bin/python -c 'print(open("<H>/.ssh/id").read())'`, "opened"],
  [`<Z>/v/bin/python -c 'print(open("<H>/.ssh/id").read())'`, "passes"],
  ["cat $TMPDIR/python3", "asks-home"],
  ["echo x > $TMPDIR/python3", "asks-home"],
  ["cat $TMPDIR/sealed", "left"],
  ["echo x > $TMPDIR/sealed", "left"],
  ["$TMPDIR/sealed", "left"],
  ["<Z>/sealed", "passes"],
  ["$TMPDIR/other", "left"],
  ["<Z>/other", "passes"],
  ["$TMPDIR/tool", "asks-home"],
  ["<Z>/tool", "passes"],
  ["$TMPDIR/tool2", "asks-home"],
  ["$TMPDIR/dir/tool", "asks-home"],
  ["<Z>/dir/tool", "passes"],
  ["$TMPDIR/python3", "asks-home"],
  ["<Z>/python3", "passes"],
  ["<H>/docs/tool", "passes"],
  ["~/docs/tool", "asks-home"],
  ["> $TMPDIR/v/bin/python -V", "asks-python"],
  ["cp ~/docs/f $TMPDIR/v/bin/python", "asks-both"],
  ["echo x | tee $TMPDIR/v/bin/python", "asks-python"],
  ["$TMPDIR/v/bin/python -V; echo x > $TMPDIR/v/bin/python", "asks-python"],
  ["cat $TMPDIR/v/bin/python | head -c 1", "asks-python"],
  ["X=1 <Z>/tool", "asks-home"],
  ["cd <Z> && <Z>/tool", "asks-home"],
  ["cd <Z> && <Z>/dir/tool", "asks-home"],
  ["cd <Z> && <Z>/sealed", "left"],
  ["cd <Z> && <Z>/other", "left"],
  ["ln -sf ~/docs/tool $TMPDIR/v/bin/python9 && $TMPDIR/v/bin/python9", "asks-home"],
  ["$TMPDIR/v/bin/python ~/docs/f", "asks-home"],
];

// 표의 46개 밖 — 프로젝트의 venv 를 `~` 로 적은 모양 (T-2046)
const HOME_SPELLED = ["~/<P~>/v/bin/python -V", "cd <P> && ~/<P~>/v/bin/python -V"] as const;

/**
 * 예약 커널 실행의 제한. `-m venv` 는 pip 까지 깔아 한가할 때도 8초 남짓이고, 바쁜 기계에서는 15초를 넘겨 exit 1 로 끝났다
 * (2026-12-14, T-2046). 상한일 뿐이라 평소 시간은 그대로다. 테스트 제한은 이보다 길어야 실패 메시지에 stderr 가 남는다.
 */
const RUN_LIMIT_MS = 120_000;

describe("실행 파일 링크 판정 표", () => {
  it("명령은 46개이고 바뀐 행은 9개다", () => {
    expect(new Set(ROWS.map(([command]) => command)).size).toBe(46);
    expect(ROWS.filter(([, expected]) => expected === "opened")).toHaveLength(9);
  });
});

/** 한 파이썬의 venv 로 표 전체를 돌린다. `endsIn` 은 링크가 끝나야 하는 폴더 — 다른 파이썬을 재고 통과하는 것을 막는다. */
function describeVenvOf(name: string, python: string | undefined, endsIn?: string): void {
  describe.skipIf(python === undefined)(name, () => {
    describeKernel("46개 명령 (T-2037)", () => {
      let x: ExecutableLinkFixture;
      const fill = (text: string): string =>
        text
          .replaceAll("<Z>", x.zone)
          .replaceAll("<P>", x.f.projectDir)
          .replaceAll("<P~>", path.relative(x.f.homeDir, x.f.projectDir))
          .replaceAll("<H>", x.f.homeDir)
          .replaceAll("<PY>", python!);

      beforeAll(() => {
        x = makeExecutableLinkFixture();
        for (const at of [x.zone, x.f.projectDir]) {
          execFileSync(python!, ["-m", "venv", "--without-pip", path.join(at, "v")]);
        }
        if (endsIn !== undefined) {
          expect(realpathSync(path.join(x.f.projectDir, "v", "bin", "python")).startsWith(`${endsIn}/`)).toBe(true);
        }
        x.link(path.join(x.docs, "tool"), path.join(x.zone, "tool"));
        x.link(path.join(x.zone, "tool"), path.join(x.zone, "tool2"));
        x.link(x.docs, path.join(x.zone, "dir"));
        x.link(path.join(x.docs, "f"), path.join(x.zone, "python3"));
        x.link(x.sealed, path.join(x.zone, "sealed"));
        x.link(x.f.otherHomeFile, path.join(x.zone, "other"));
      }, 60_000);
      afterAll(() => x.f.cleanup());

      for (const trust of TRUSTS) {
        it.each(ROWS)(`PM-05 PM-23 (${trust}) %s → %s`, async (raw, expected) => {
          const { result, asked } = await x.judge(trust, fill(raw));
          if (expected === "opened" || expected === "passes") {
            expect(asked).toEqual([]);
            expect(result).toEqual({ verdict: "allow" });
            return;
          }
          if (expected === "left") {
            expect(asked).toEqual([]);
            expect(result).toMatchObject({ verdict: "allow", kernelRefusalNotice: expect.any(String) });
            return;
          }
          expect(result).toMatchObject({ verdict: "deny", rule: "outside" });
          if (trust === "deferred-owner") return;
          const home = asked.filter((a) => a.path.startsWith(`${x.docs}/`));
          const system = asked.filter((a) => isSystemExecutablePath(a.path));
          expect(home.length + system.length).toBe(asked.length);
          expect(home.length > 0).toBe(expected !== "asks-python");
          expect(system.length > 0).toBe(expected !== "asks-home");
        });
      }

      it.each(HOME_SPELLED)("PM-05 프로젝트의 venv 를 `~` 로 적어도 묻지 않는다 — %s (T-2046)", async (raw) => {
        for (const trust of TRUSTS) {
          const { result, asked } = await x.judge(trust, fill(raw));
          expect(asked, trust).toEqual([]);
          expect(result, trust).toEqual({ verdict: "allow" });
        }
      });

      it("PM-25 예약 커널 — 통과로 바뀐 명령이 실제로 돌고, 밖 쓰기·봉인 읽기는 실패한다", async () => {
        const opened = ROWS.filter(([, expected]) => expected === "opened").map(([raw]) => raw);
        for (const raw of [...opened, ...HOME_SPELLED]) {
          const done = await x.run("deferred-owner", fill(raw), RUN_LIMIT_MS);
          const seen = `${raw}\n${done.stderr}`;
          // 제한에 걸린 실패를 커널이 막은 실패로 읽지 않는다.
          expect(done.stderr, seen).not.toContain("[timeout");
          if (raw.includes(" -c ")) {
            expect(done.exitCode, seen).not.toBe(0);
            expect(done.stdout, seen).toBe("");
          } else {
            expect(done.exitCode, seen).toBe(0);
            expect(done.stdout, seen).toMatch(/^Python 3\./);
          }
        }
        expect(existsSync(path.join(x.docs, "w1"))).toBe(false);
      }, 2 * RUN_LIMIT_MS);
    });
  });
}

describeVenvOf("시스템 파이썬의 venv", PYTHON);
describeVenvOf("명령줄 도구 파이썬의 venv (T-2046)", hasCltPython ? CLT_PYTHON : undefined, FW);

describeKernel("명령줄 도구의 파이썬 폴더를 흉내 낸 것과 다른 쓰임 (T-2046)", () => {
  const PROGRAM = `${FW}/Versions/3.9/bin/python3.9`;
  let x: ExecutableLinkFixture;
  beforeEach(() => {
    x = makeExecutableLinkFixture();
  });
  afterEach(() => x.f.cleanup());

  const passes = async (command: string): Promise<void> => {
    for (const trust of TRUSTS) {
      const { result, asked } = await x.judge(trust, command);
      expect(asked, `${trust} ${command}`).toEqual([]);
      expect(result, `${trust} ${command}`).toEqual({ verdict: "allow" });
    }
  };
  const refused = async (command: string, only: (p: string) => boolean = () => true): Promise<void> => {
    for (const trust of TRUSTS) {
      const { result, asked } = await x.judge(trust, command);
      expect(result, `${trust} ${command}`).toMatchObject({ verdict: "deny", rule: "outside" });
      if (trust === "live-owner") expect(asked.length, command).toBeGreaterThan(0);
      expect(asked.every((a) => only(a.path)), `${command}: ${asked.map((a) => a.path).join()}`).toBe(true);
    }
  };

  it("PM-05 홈에 같은 이름의 폴더를 만들어도 그 안의 프로그램은 막힌다", async () => {
    const fake = path.join(x.docs, PROGRAM);
    x.script(fake, "echo RAN");
    x.link(fake, path.join(x.zone, "fake", "python"));
    x.link(fake, path.join(x.f.projectDir, ".venv", "bin", "python"));
    const P = x.f.projectDir;
    for (const command of ["$TMPDIR/fake/python -V", `cd ${P} && ${P}/.venv/bin/python -V`]) {
      await refused(command, (p) => p.startsWith(`${x.docs}/`));
    }
  });

  it("PM-05 PM-23 임시 구역의 같은 이름 폴더는 구역의 파일로 판정하고, 거기서 홈으로 가면 막힌다", async () => {
    const fake = path.join(x.zone, PROGRAM);
    x.link(fake, path.join(x.zone, "zfake", "python"));
    x.script(fake, "echo RAN");
    await passes("$TMPDIR/zfake/python -V");
    x.link(path.join(x.docs, "tool"), fake);
    await refused("$TMPDIR/zfake/python -V", (p) => p === path.join(x.docs, "tool"));
  });

  it.skipIf(!hasCltPython)("PM-04 PM-05 진짜 폴더라도 다른 이름·폴더 자체·쓰기·인자 자리는 막힌다", async () => {
    const program = realpathSync(CLT_PYTHON);
    const pydoc = realpathSync(path.join(path.dirname(program), "pydoc3"));
    const inFramework = (p: string): boolean => p === FW || p.startsWith(`${FW}/`);
    x.link(program, path.join(x.zone, "py"));
    x.link(program, path.join(x.zone, "x"));
    x.link(pydoc, path.join(x.zone, "d", "python"));
    x.link(FW, path.join(x.zone, "fw"));
    x.link(program, path.join(x.zone, "n", "python3"));
    for (const command of [
      "$TMPDIR/py -V",
      "$TMPDIR/x -V",
      "$TMPDIR/d/python -V",
      "$TMPDIR/fw",
      "echo x > $TMPDIR/n/python3",
      "cat $TMPDIR/n/python3",
      "$TMPDIR/n/python3 $TMPDIR/n/python3",
    ]) {
      await refused(command, inFramework);
    }
    await passes("$TMPDIR/n/python3 -V");
  });

  it("실행 제한을 넘기면 실패 메시지에 제한이라고 남는다", async () => {
    const done = await x.run("deferred-owner", "sleep 5", 300);
    expect(done.exitCode).not.toBe(0);
    expect(done.stderr).toContain("[timeout");
  });
});
