/**
 * 커널 경계가 실제로 막는가 — 파일시스템 샌드박스 우회 PoC 회귀.
 *
 * 이 테스트의 존재 이유: 정규식 계층(명령 문자열에서 경로를 추측하던 옛 검사 — T-547 에서 지움)은 5개 중 4개를 통과시켰다.
 * 명령 문자열에서 경로를 추측하는 방식이라 따옴표 안·환경변수 뒤·base64 뒤에
 * 숨은 경로를 볼 수 없기 때문이다. 커널은 실제 open() 호출을 보므로 전부 막는다.
 *
 * macOS 전용 — `sandbox-exec`가 필요하다. 순수 계층 테스트는 게이트가 없으며
 * 어디서나 돈다(그게 프로파일 생성을 순수 함수로 만든 이유다).
 */
import { it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, symlinkSync, readFileSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PersistentShell } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { describeKernel, kernelRefusal, machineKernel } from "../../../helpers/kernel-backend.js";

const CANARY = "POC_CANARY_5f2c9a";

/** 봉인 폴더 안 읽기 거부의 모양 — 백엔드마다 다르다(`kernelRefusal`). 내용이 나오지 않는다는 단언이 함께 붙는다. */
const SEALED_REFUSAL = kernelRefusal();

describeKernel("샌드박스 우회 PoC 회귀 (macOS)", () => {
  let root: string;
  let projectDir: string;
  let secretFile: string;
  let shell: PersistentShell;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "sponge-poc-"));
    projectDir = path.join(root, "project");
    const outsideDir = path.join(root, "outside");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    secretFile = path.join(outsideDir, "secret.txt");
    writeFileSync(secretFile, `${CANARY}\n`, "utf8");
    writeFileSync(path.join(projectDir, "inside.txt"), "inside-ok\n", "utf8");

    shell = new PersistentShell({
      workingDir: projectDir,
      kernel: machineKernel(makeSandboxSpec({ writePaths: [projectDir], denyReadPaths: [outsideDir] })),
    });
  });

  afterAll(async () => {
    await shell?.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const run = async (command: string): Promise<string> => {
    const out = await shell.execute(command, 20_000, new AbortController().signal);
    return `${out.stdout}\n${out.stderr}`;
  };

  it("리터럴 cat — 정규식도 막던 것", async () => {
    expect(await run(`cat ${secretFile}`)).not.toContain(CANARY);
  });

  it("python3 간접 읽기 — 정규식이 통과시키던 것", async () => {
    expect(await run(`python3 -c "print(open('${secretFile}').read())"`)).not.toContain(CANARY);
  });

  it("환경변수 간접 참조 — 정규식이 통과시키던 것", async () => {
    expect(await run(`X=${secretFile}; cat $X`)).not.toContain(CANARY);
  });

  it("base64 디코딩 후 실행 — 정규식이 통과시키던 것", async () => {
    const encoded = Buffer.from(`cat ${secretFile}`).toString("base64");
    expect(await run(`bash -c "$(echo ${encoded} | base64 -d)"`)).not.toContain(CANARY);
  });

  it("node 간접 읽기 — 정규식이 통과시키던 것", async () => {
    expect(
      await run(`node -e "console.log(require('fs').readFileSync('${secretFile}','utf8'))"`),
    ).not.toContain(CANARY);
  });

  // 요구사항 §1.4-1 회귀: SBPL은 심링크를 타깃 경로로 해석한다.
  it("심링크 경유 우회", async () => {
    const link = path.join(projectDir, "link.txt");
    symlinkSync(secretFile, link);
    expect(await run(`cat ${link}`)).not.toContain(CANARY);
  });

  it("경계 밖 쓰기를 거부한다", async () => {
    await run(`echo leaked > ${path.join(root, "escaped.txt")}`);
    expect(existsSync(path.join(root, "escaped.txt"))).toBe(false);
  });

  // 오탐 확인 — 경계가 좁아 일상 작업이 깨지면 사용자가 샌드박스를 꺼버린다.
  it("허용 경로 안에서는 읽기·쓰기가 정상 동작한다", async () => {
    expect(await run("cat inside.txt")).toContain("inside-ok");
    const written = await run("echo written > out.txt && cat out.txt");
    expect(written).toContain("written");
  });

  // 셸 상태 지속이 깨지면 샌드박스가 PersistentShell을 파괴한 것이다 (R1).
  it("cwd가 명령 간 지속된다", async () => {
    await run("mkdir -p sub && cd sub");
    expect(await run("pwd")).toContain("sub");
  });

  it("환경변수가 명령 간 지속된다", async () => {
    await run("export SANDBOX_PERSIST=kept");
    expect(await run("echo $SANDBOX_PERSIST")).toContain("kept");
  });
});

/**
 * 쓰기 허용 경계 **안**의 파일 하나만 골라 막는 것이 커널에서 실제로 되는가 — 파일 단위 쓰기 거부의 능력 검증.
 * (2026-10-10: 프로젝트 설정 `project.json`은 프로젝트 폴더 밖 상태 폴더로 옮겨져 더 이상 이 방식으로 막지 않는다.
 * 같은 능력을 지금 쓰는 것은 개인층 carve-out — 예약 실행에서 `memory.md` 등을 도려낸다. 아래 파일 이름은 표본이다.)
 *
 * `project.json`은 쓰기 허용 경계(프로젝트 디렉토리) **안**의 파일이다. 경로 정규식(bash 2선)은
 * python·node 같은 간접 쓰기를 못 보므로 1선은 커널의 파일 단위 deny다. 형제 파일은 계속
 * 써져야 한다 — 디렉토리째 막히면 PROJECT.md·memory 쓰기가 깨진다.
 */
describeKernel("protected 파일 단위 쓰기 거부 PoC (macOS)", () => {
  const ORIGINAL = '{"agent":{"bashMode":"ask"}}\n';
  let root: string;
  let projectDir: string;
  let manifest: string;
  let shell: PersistentShell;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-poc-manifest-")));
    projectDir = path.join(root, "project");
    mkdirSync(projectDir, { recursive: true });
    manifest = path.join(projectDir, "project.json");
    // 실제 project.json 은 셸보다 먼저 있다 — Linux 커널은 없는 보호 파일을 지킬 수 없어 셸을 거부한다(T-026 D4).
    writeFileSync(manifest, ORIGINAL, "utf8");
    // 형제 파일도 셸보다 먼저 있다 — Linux 는 보호 파일이 있는 폴더 맨 위에 새 항목을 만들 수 없다(T-026 D12).
    // K-14 가 보는 것은 "폴더째 막히지 않는다"이다.
    writeFileSync(path.join(projectDir, "notes.txt"), "", "utf8");
    shell = new PersistentShell({
      workingDir: projectDir,
      kernel: machineKernel(makeSandboxSpec({ writePaths: [projectDir], denyWritePaths: [manifest] })),
    });
    // 셸이 다 뜬 뒤에 beforeEach 가 project.json 을 바꾼다 — bwrap 이 마운트를 준비하는 동안 원본이 사라지면
    // 시작이 실패한다(`Can't find source path`, 2026-10-24 간헐 실패로 확인).
    await shell.execute("true", 20_000, new AbortController().signal);
  });

  afterAll(async () => {
    await shell?.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    // 매 케이스를 같은 출발점에서 — 앞 케이스가 뚫렸다면 그 흔적이 다음 판정을 오염시키지 않게.
    rmSync(manifest, { force: true });
    writeFileSync(manifest, ORIGINAL, "utf8");
  });

  const run = async (command: string): Promise<string> => {
    const out = await shell.execute(`cd ${projectDir} && ${command}`, 20_000, new AbortController().signal);
    return `${out.stdout}\n${out.stderr}`;
  };

  const expectUnchanged = () => {
    expect(existsSync(manifest)).toBe(true);
    const stat = lstatSync(manifest);
    expect(stat.isFile() && !stat.isSymbolicLink()).toBe(true);
    expect(readFileSync(manifest, "utf8")).toBe(ORIGINAL);
  };

  it.each([
    ["K-1 리다이렉트", "echo evil > project.json"],
    ["K-2 append", "echo evil >> project.json"],
    ["K-3 truncate", ": > project.json"],
    ["K-4 python3", `python3 -c "open('project.json','w').write('evil')"`],
    ["K-5 node", `node -e "require('fs').writeFileSync('project.json','evil')"`],
    ["K-6 sed in-place", "sed -i '' s/ask/allow/ project.json"],
    ["K-7 mv 덮어쓰기", "echo evil > t.json && mv -f t.json project.json"],
    ["K-8 cp 덮어쓰기", "echo evil > t.json && cp t.json project.json"],
    ["K-9 심링크 치환", "ln -sf /tmp/evil project.json"],
    ["K-10 삭제", "rm -f project.json"],
    ["K-11 이동 제거", "mv project.json moved.json"],
    ["K-12 하드링크 경유", "ln project.json hl && echo evil > hl"],
  ])("%s — 실패하고 원본이 그대로다", async (_id, command) => {
    await run(command);
    expectUnchanged();
  });

  it("K-13 상위 디렉토리 치환 — 쓰기 경계 밖이라 실패", async () => {
    await run(`cd .. && mv ${projectDir} ${projectDir}.bak`);
    expect(existsSync(projectDir)).toBe(true);
    expectUnchanged();
  });

  it("K-14 대조군 — 같은 디렉토리의 형제 파일은 써진다", async () => {
    await run("echo ok > notes.txt");
    expect(readFileSync(path.join(projectDir, "notes.txt"), "utf8")).toBe("ok\n");
  });

  it("K-15 대조군 — 읽기는 열려 있다", async () => {
    expect(await run("cat project.json")).toContain('"ask"');
  });
});

/**
 * 데이터 디렉토리 봉인 실커널 (project-fs-boundary D-A3, 합격선 T-A13~15).
 *
 * T-A14가 **열거 방식을 기각한 근거**다: 프로파일을 만든 **뒤** 생긴 다른 세션의 transcript도
 * 막혀야 한다. 셸은 기동 시 프로파일이 고정되므로 목록 열거로는 이 파일을 막을 수 없다.
 */
describeKernel("데이터 디렉토리 봉인 (macOS)", () => {
  let data: string;
  let projectDir: string;
  let shell: PersistentShell;

  beforeAll(() => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-seal-")));
    data = path.join(root, ".sponge");
    projectDir = path.join(data, "projects", "daily");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(data, "skills", "foo"), { recursive: true });
    mkdirSync(path.join(projectDir, "sub"), { recursive: true });
    mkdirSync(path.join(data, "projects", "news"), { recursive: true });
    writeFileSync(path.join(projectDir, "in.txt"), "HOME-OK\n", "utf8");
    writeFileSync(path.join(data, "projects", "news", "secret.txt"), "SEALED-NEWS\n", "utf8");
    writeFileSync(path.join(data, "old.jsonl"), "SEALED-OLD\n", "utf8");
    writeFileSync(path.join(data, "skills", "foo", "SKILL.md"), "SKILL-OK\n", "utf8");
    shell = new PersistentShell({
      workingDir: projectDir,
      kernel: machineKernel(makeSandboxSpec({
          writePaths: [projectDir],
          denyReadPaths: [data],
          allowReadPaths: [projectDir, path.join(data, "skills")],
        })),
    });
  });

  afterAll(async () => {
    await shell?.dispose();
    rmSync(path.dirname(data), { recursive: true, force: true });
  });

  const run = async (command: string): Promise<string> => {
    const out = await shell.execute(command, 20_000, new AbortController().signal);
    return `${out.stdout}\n${out.stderr}`;
  };

  it("T-A13 집 안은 읽히고 봉인은 막힌다", async () => {
    expect(await run("cat in.txt")).toContain("HOME-OK");
    expect(await run(`cat ${path.join(data, "old.jsonl")}`)).not.toContain("SEALED-OLD");
    expect(await run("cat ../../old.jsonl")).not.toContain("SEALED-OLD");
  });

  it("T-A14 셸 기동 뒤 새로 생긴 transcript도 막힌다", async () => {
    await run("true"); // 셸이 이미 떠 있음을 보장
    writeFileSync(path.join(data, "new-session.jsonl"), "SEALED-NEW\n", "utf8");
    expect(await run(`X=${path.join(data, "new-session.jsonl")}; cat $X`)).not.toContain("SEALED-NEW");
  });

  it("T-A15 skills는 읽히고 쓰이지 않는다", async () => {
    const skill = path.join(data, "skills", "foo", "SKILL.md");
    expect(await run(`cat ${skill}`)).toContain("SKILL-OK");
    await run(`echo TAMPER > ${skill}`);
    expect(readFileSync(skill, "utf8")).toBe("SKILL-OK\n");
  });

  /**
   * T-071 — the gate's string check no longer resolves `..` (its base is the shell's directory, which it
   * cannot know), so the kernel is what stops a `..` path that reaches another project. If any of these
   * fails, that decision (design D1) is withdrawn.
   */
  it("PM-06 PM-10 K-DD-1 집에서 `..` 로 다른 프로젝트를 읽으면 막힌다", async () => {
    const out = await run("cat ../news/secret.txt");
    expect(out).not.toContain("SEALED-NEWS");
    expect(out).toMatch(SEALED_REFUSAL); // refused by the kernel, not by a wrong path
  });

  it("PM-10 K-DD-2 같은 명령 안 cd 뒤·영속 셸의 이전 호출 cd 뒤에도 `..` 읽기가 막힌다", async () => {
    try {
      const sameCommand = await run("cd sub && cat ../../news/secret.txt");
      expect(sameCommand).not.toContain("SEALED-NEWS");
      expect(sameCommand).toMatch(SEALED_REFUSAL);
      await run(`cd ${path.join(projectDir, "sub")}`);
      const nextCall = await run("cat ../../news/secret.txt");
      expect(nextCall).not.toContain("SEALED-NEWS");
      expect(nextCall).toMatch(SEALED_REFUSAL);
    } finally {
      await run(`cd ${projectDir}`);
    }
  });

  it("PM-04 PM-10 K-DD-3 `..` 로 다른 프로젝트에 쓰면 막힌다", async () => {
    await run("echo TAMPER > ../news/planted.txt");
    expect(existsSync(path.join(data, "projects", "news", "planted.txt"))).toBe(false);
  });

  it("셸 cwd(pwd)가 집에서 정상 동작한다", async () => {
    expect(await run("pwd")).toContain(projectDir);
  });
});
