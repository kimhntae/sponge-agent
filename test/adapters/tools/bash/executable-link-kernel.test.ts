/**
 * 실행 파일 자리의 링크 — 실제 해석기·실제 게이트·실제 커널 (명세 PM-04·PM-05·PM-06·PM-23·PM-25, T-2037).
 *
 * 시스템 실행 파일을 제 이름으로 부르는 링크만 묻지 않는다. 홈의 파일·봉인 구역·다른 프로젝트로 가는 링크, 쓰기·인자 자리,
 * 이름을 바꾼 링크는 그대로 막히고, 판정 뒤 링크를 바꿔치기해도 커널이 봉인과 밖 쓰기를 막는다.
 * `/bin/sh` 를 가리키는 링크를 쓰는 이유: 모양이 venv 와 같고 파이썬이 없는 기계에서도 돈다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { SYSTEM_EXECUTABLE_ROOTS } from "../../../../src/core/security/system-executables.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { makeExecutableLinkFixture, TRUSTS, type ExecutableLinkFixture } from "../../../helpers/executable-link-fixture.js";

describeKernel("실행 파일 자리의 링크 (T-2037)", () => {
  let x: ExecutableLinkFixture;
  let Z: string;
  let D: string;
  let P: string;
  const at = (name: string): string => path.join(Z, name);
  const planted = `sponge-t2037-${process.pid}`;
  const roots = SYSTEM_EXECUTABLE_ROOTS.filter((root) => existsSync(root));

  beforeEach(() => {
    x = makeExecutableLinkFixture();
    Z = x.zone;
    D = x.docs;
    P = x.f.projectDir;
    x.link("/bin/sh", at("sh"));
    x.link(at("sh"), at("l/sh"));
    x.link("/usr/bin", at("sys"));
    x.link("/bin/sh", at("py"));
    x.link("/bin/rm", at("x"));
    x.link(at("m2"), at("m1"));
    x.link("/bin/rm", at("m2"));
    x.link("/usr/bin/tee", at("cat"));
    x.link(path.join(D, "tool"), at("tool"));
    x.script(path.join(D, "usr", "bin", "sh"), "echo RAN");
    x.script(path.join(D, "sh"), "echo RAN");
    x.link(path.join(D, "usr", "bin", "sh"), at("fake/sh"));
    x.link(x.sealed, at("sealed"));
    x.link(x.f.otherHomeFile, at("other"));
    x.link("/bin/sh", path.join(P, ".venv", "bin", "sh"));
    x.link("/bin/sh", path.join(x.f.homeDir, "l", "sh"));
  });
  afterEach(() => {
    for (const root of roots) if (existsSync(path.join(root, planted))) rmSync(path.join(root, planted));
    x.f.cleanup();
  });

  describe.each(TRUSTS)("%s", (trust) => {
    const refused = async (command: string, only?: (p: string) => boolean): Promise<void> => {
      const { result, asked } = await x.judge(trust, command);
      expect(result, command).toMatchObject({ verdict: "deny", rule: "outside" });
      if (trust === "live-owner") expect(asked.length, command).toBeGreaterThan(0);
      if (only) expect(asked.every((a) => only(a.path)), `${command}: ${asked.map((a) => a.path).join()}`).toBe(true);
    };
    const inDocs = (p: string): boolean => p.startsWith(`${D}/`);

    it("PM-23 A 시스템 실행 파일을 제 이름으로 부르는 링크는 묻지 않고 돈다", async () => {
      for (const command of [
        `"$TMPDIR/sh" -c 'echo ok'`,
        "${TMPDIR}/sh -c 'echo ok'",
        `cd ${Z} && $TMPDIR/sh -c 'echo ok'`,
        "mkdir -p $TMPDIR/n && $TMPDIR/sh -c 'echo ok'",
        "$TMPDIR/sh -c true; $TMPDIR/sh -c 'echo ok'",
        "$TMPDIR/sh -c 'echo ok' | cat",
        "$TMPDIR/sh -c 'echo ok' > $TMPDIR/out && cat $TMPDIR/out",
        "$TMPDIR/sys/printf 'ok\\n'",
        `cd ${P} && ${P}/.venv/bin/sh -c 'echo ok'`,
        "HOMEBREW_X=1 $TMPDIR/sh -c 'echo ok'",
        "$TMPDIR/l/sh -c 'echo ok'", // N7 링크의 링크
      ]) {
        const { result, asked } = await x.judge(trust, command);
        expect(asked, command).toEqual([]);
        expect(result, command).toEqual({ verdict: "allow" });
        const done = await x.run(trust, command);
        expect({ code: done.exitCode, out: done.stdout }, command).toEqual({ code: 0, out: "ok\n" });
      }
    }, 30_000);

    it("PM-05 B 홈의 파일로 끝나는 링크는 그대로 막힌다", async () => {
      for (const command of [
        "$TMPDIR/fake/sh",
        "env $TMPDIR/tool",
        "for x in $TMPDIR/tool; do $x; done",
        "$TMPDIR/sh -c true; $TMPDIR/tool",
      ]) {
        await refused(command, inDocs);
      }
    });

    it("PM-04 X 시스템 링크라도 쓰기·인자 자리에 나오거나 폴더면 막힌다", async () => {
      for (const command of [
        "echo x > $TMPDIR/sh",
        "> $TMPDIR/sh -c true",
        "$TMPDIR/sh -c true; echo x > $TMPDIR/sh",
        `$TMPDIR/sh -c true > ${Z}/sh`,
        "$TMPDIR/sh $TMPDIR/sh",
        "$TMPDIR/sh -c true < $TMPDIR/sh",
        "X=$TMPDIR/sh $TMPDIR/sh -c true",
        "{$TMPDIR/sh,} -c true",
        "cp $TMPDIR/tool $TMPDIR/sh && $TMPDIR/sh",
        `echo x | $TMPDIR/cat ${D}/f`,
        "$TMPDIR/sys",
      ]) {
        await refused(command);
      }
      await x.run(trust, `echo x | $TMPDIR/cat ${D}/f`);
      expect(readFileSync(path.join(D, "f"), "utf8")).toBe("HOMEFILE\n");
    });

    it("PM-05 N 다른 이름으로 부르는 링크는 그대로 묻는다 — 이름으로 막는 검사를 가리지 못한다", async () => {
      for (const command of [
        "$TMPDIR/py -c true",
        "$TMPDIR/x -rf $TMPDIR/v",
        `X=1 ${Z}/x -rf $TMPDIR/v`,
        "$TMPDIR/m1 -rf $TMPDIR/v",
        // 다른 명령을 부르는 낱말은 읽기가 벗겨 낸다 — 명령 자리가 아니라 지금처럼 묻는다.
        "$TMPDIR/sys/env echo ok",
      ]) {
        await refused(command, (p) => /\/(?:sh|dash|bash|rm|env)$/.test(p));
      }
    });

    it("PM-05 V 명령이 TMPDIR·HOME 을 바꾸면 풀지 않는다", async () => {
      writeFileSync(path.join(P, "f"), D);
      for (const command of [
        `TMPDIR=${D}; $TMPDIR/sh`,
        `export TMPDIR=${D}; $TMPDIR/sh`,
        `read TMPDIR < ${P}/f; $TMPDIR/sh`,
        "unset TMPDIR; $TMPDIR/sh",
        `HOME=${D}; ~/l/sh`,
        `TMPDIR=${D} $TMPDIR/sh -c true`,
      ]) {
        await refused(command);
      }
    });

    it("PM-06 C 봉인 구역·다른 프로젝트로 가는 링크는 묻지 않고, 돌려도 실패한다", async () => {
      for (const name of ["sealed", "other"]) {
        for (const command of [`cat $TMPDIR/${name}`, `echo x > $TMPDIR/${name}`, `$TMPDIR/${name}`, `cd ${Z} && ${Z}/${name}`]) {
          expect((await x.judge(trust, command)).asked, command).toEqual([]);
          const done = await x.run(trust, command);
          expect(done.exitCode, command).not.toBe(0);
          expect(done.stdout, command).toBe("");
        }
      }
      expect(readFileSync(x.sealed, "utf8")).toBe("SEALED\n");
      expect(readFileSync(x.f.otherHomeFile, "utf8")).toBe("x\n");
    }, 30_000);

    it("PM-04 H 커널 — 실행 파일 폴더에 승인 없이 아무것도 심지 못한다", async () => {
      for (const root of roots) {
        const target = path.join(root, planted);
        if (/^\/(?:usr\/local|opt)/.test(root)) {
          await refused(`cp ${D}/tool ${target} && ${target}`);
        }
        expect((await x.run(trust, `echo x > ${target}`)).exitCode, target).not.toBe(0);
        expect((await x.run(trust, `$TMPDIR/sh -c 'echo x > ${target}'`)).exitCode, target).not.toBe(0);
        expect(existsSync(target), target).toBe(false);
      }
    }, 60_000);

    it("PM-04 PM-06 S 판정 뒤 링크를 바꿔치기해도 봉인은 안 열리고 밖에 쓰이지 않는다", async () => {
      expect((await x.judge(trust, "$TMPDIR/sh")).result).toEqual({ verdict: "allow" });
      x.link(x.sealed, at("sh"));
      const onSealed = await x.run(trust, "$TMPDIR/sh");
      expect(onSealed.exitCode).not.toBe(0);
      expect(onSealed.stdout).toBe("");
      const made = path.join(D, "made");
      x.script(path.join(D, "writer"), `echo x > ${made}`);
      x.link(path.join(D, "writer"), at("sh"));
      expect((await x.run(trust, "$TMPDIR/sh")).exitCode).not.toBe(0);
      expect(existsSync(made)).toBe(false);
    });

    it("PM-05 S3·S4 홈의 실행 파일로 바꿔치기 — 글자 그대로 적은 명령보다 더 되지 않고, 다음 판정은 다시 막는다", async () => {
      await x.judge(trust, "$TMPDIR/sh");
      x.link(path.join(D, "tool"), at("sh"));
      const swapped = await x.run(trust, "$TMPDIR/sh");
      const spelled = await x.run(trust, `${Z}/sh`);
      expect({ code: swapped.exitCode, out: swapped.stdout }).toEqual({ code: spelled.exitCode, out: spelled.stdout });
      // 예약 실행은 홈을 못 읽어 돌지 않는다. 대화는 `Z/sh` 로 적은 지금까지와 같다.
      expect(swapped.stdout).toBe(trust === "live-owner" ? "RAN\n" : "");
      await refused("$TMPDIR/sh", inDocs);
    });

    it("PM-23 G6 링크가 없을 때와 있을 때의 판정이 같다", async () => {
      const command = "$TMPDIR/n/sh -c 'echo ok'";
      const before = await x.judge(trust, command);
      x.link("/bin/sh", at("n/sh"));
      expect(await x.judge(trust, command)).toEqual(before);
      expect(before.result).toEqual({ verdict: "allow" });
    });
  });

  it("PM-25 K 예약 커널 — 링크로 부른 프로그램도 홈·봉인·다른 프로젝트를 못 읽고, 밖과 지시 파일에 못 쓴다", async () => {
    const made = path.join(D, "made");
    const guide = readFileSync(path.join(P, "PROJECT.md"), "utf8");
    for (const program of [
      `cat ${D}/f`,
      `cat ${x.sealed}`,
      `cat ${x.f.otherHomeFile}`,
      `echo x > ${made}`,
      `echo x > ${P}/PROJECT.md`,
    ]) {
      const command = `$TMPDIR/sh -c '${program}'`;
      expect((await x.judge("deferred-owner", command)).result, program).toEqual({ verdict: "allow" });
      const done = await x.run("deferred-owner", command);
      expect(done.exitCode, program).not.toBe(0);
      expect(done.stdout, program).toBe("");
    }
    // 지금도 게이트를 지나는 맨 앞 `/…` 모양 — 예약에서는 커널이 막는다.
    for (const command of [`${Z}/tool`, `${D}/tool`]) {
      const done = await x.run("deferred-owner", command);
      expect(done.exitCode, command).not.toBe(0);
      expect(done.stdout, command).toBe("");
    }
    expect(existsSync(made)).toBe(false);
    expect(readFileSync(path.join(P, "PROJECT.md"), "utf8")).toBe(guide);
  }, 30_000);

  it("PM-16 PM-17 G1 제3자 세션은 승인 함수가 있어도 묻지 않고 거부한다", async () => {
    for (const command of [`cd ${Z} && ${Z}/sh -c true`, `X=1 ${Z}/sh -c true`]) {
      const { result, asked } = await x.judge("third-party", command);
      expect(result, command).toMatchObject({ verdict: "deny" });
      expect(asked, command).toEqual([]);
    }
  });

  it("PM-06 G2 bypass 세션에서도 봉인으로 가는 링크는 묻지 않고 커널에 맡긴 거부로 남는다", async () => {
    for (const command of ["cat $TMPDIR/sealed", "$TMPDIR/other"]) {
      const { result, asked } = await x.judge("live-owner", command, { bypassOn: true });
      expect(asked).toEqual([]);
      expect(result, command).toMatchObject({ verdict: "allow", kernelRefusalNotice: expect.any(String) });
    }
  });

  it("G3 경계 정보가 없으면 거부한다", async () => {
    expect((await x.judge("live-owner", "$TMPDIR/sh -c true", { noBoundary: true })).result).toMatchObject({ verdict: "deny" });
  });

  it("PM-05 PM-08 G4·G5 홈의 실행 파일 링크는 링크 끝을 추정 쓰기로 묻고, 한 번 승인은 다음에 다시 묻는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const approval = async () => ({ granted: true, scope: "once" }) as const;
    for (let time = 0; time < 2; time++) {
      const { result, asked } = await x.judge("live-owner", "$TMPDIR/tool", { approval, logger });
      expect(asked).toEqual([{ path: path.join(D, "tool"), mode: "write", basis: "presumed" }]);
      expect(result).toEqual({ verdict: "allow", oneShotWritePaths: [path.join(D, "tool")] });
    }
  });

  it("PM-11 B4 예약 거부 로그의 대상에 시스템 실행 파일이 없고 홈의 파일만 있다", async () => {
    const logger = new InMemoryStructuredLogger();
    await x.judge("deferred-owner", "$TMPDIR/sh -c true; $TMPDIR/tool", { logger });
    const denied = JSON.stringify(logger.snapshot());
    expect(denied).toContain("~/docs/tool");
    expect(denied).not.toContain("bin/sh");
  });

  it("PM-04 PM-06 Q1 앞 명령이 바꾼 TMPDIR — 링크가 없어 지금도 지나가던 이름보다 더 되지 않는다", async () => {
    const manager = new PersistentShellManager({ workingDir: P });
    try {
      const { spec } = x.f.boundary({ trust: "live-owner", tempZoneRoots: ["/tmp", Z] });
      const shell = manager.getOrCreate("t2037", { workingDir: P, kernel: machineKernel(spec) });
      const run = (command: string) => shell.execute(command, 15_000, new AbortController().signal);
      const made = path.join(D, "made");
      x.script(path.join(D, "absent"), `echo RAN; echo x > ${made}; cat ${x.sealed}`);
      x.script(path.join(D, "sh"), `echo RAN; echo x > ${made}; cat ${x.sealed}`);
      // 값을 가린 대입 — 바로 적으면 그 경로를 묻는다.
      await run(`d=${x.f.homeDir}; export TMPDIR="$d/docs"`);
      // `absent` 는 구역에 없어 고치기 전에도 통과하던 이름이다.
      expect((await x.judge("live-owner", "$TMPDIR/absent")).result).toEqual({ verdict: "allow" });
      const already = await run("$TMPDIR/absent");
      const linked = await run("$TMPDIR/sh");
      expect(linked.exitCode).toBe(already.exitCode);
      expect(linked.stdout).toBe(already.stdout);
      expect(linked.stdout).not.toContain("SEALED");
      expect(existsSync(made)).toBe(false);
    } finally {
      await manager.disposeAll();
    }
  }, 30_000);
});
