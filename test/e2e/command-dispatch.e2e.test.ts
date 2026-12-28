import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { SPONGE_VERSION } from "../../src/contracts/gateway/client-hello.js";
import { PROVIDER_DESCRIPTORS } from "../../src/contracts/providers/descriptor.js";
import { spongeText } from "../../src/entrypoints/sponge/sponge-text.js";

/**
 * 실제 진입점(`bin/sponge.js`)을 띄운다 — 사용자가 친 명령과 같은 경로. 데이터 디렉토리는 격리한다.
 * 출력의 언어는 설정의 `language`, 없으면 OS 로캘을 따른다. 테스트를 돌리는 기계의 로캘에 흔들리지 않게
 * 기본을 한국어 로캘로 고정하고, 영어는 케이스가 직접 넘긴다.
 */
const bin = path.resolve(import.meta.dirname, "../../bin/sponge.js");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-test-"));
// 빈 홈 — 서비스 정의(~/Library/LaunchAgents, ~/.config/systemd/user)가 홈에서 나오므로, 실제 홈을 물려주면 소유자가
// 상시 서비스를 설치한 기계에서 `gateway status` 가 always-on 으로 나온다. 기계 상태에 기대지 않게 홈도 격리한다.
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-home-"));
// 비동기로 띄운다 — spawnSync는 워커의 이벤트 루프를 막아 vitest RPC가 타임아웃난다.
// 종료 코드 없이 끝난 실행(25초 한도에 죽음·신호 종료·실행 실패)은 status 로 넘기지 않고 그 사실을 말하는 오류로 던진다 —
// 종료 코드를 묻는 단언이 `expected -1 to be 1` 로 실패해 시간 초과가 가려지지 않게(T-1836).
// 알려진 원인: macOS 는 실행(exec) 시도마다 syspolicyd 검증을 거치는데, 명령을 이름으로 몰아 띄우면 PATH 의 빗나간 시도마다
// 검증이 붙어 그 큐가 밀리고(T-1965 — `test/tooling/spawn-by-name.test.ts` 가 막는다)
// 기동 한 번이 수십 초 멈춘다(이 한도 탓이 아니다). 이 bin 은 기동 한 번에 node 를 두 번 실행한다.
const runIn = (dir: string, env: Record<string, string | undefined>, ...args: string[]) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      process.execPath,
      [bin, ...args],
      { encoding: "utf-8", timeout: 25_000, env: { ...process.env, HOME: isolatedHome, LC_ALL: "ko_KR.UTF-8", ...env, SPONGE_DATA_DIR: dir, PORT: "39917" } },
      (error, stdout, stderr) => {
        if (!error) return resolve({ status: 0, stdout, stderr });
        const { code, killed, signal } = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: NodeJS.Signals | null };
        if (typeof code === "number") return resolve({ status: code, stdout, stderr });
        const how = killed
          ? `25초 한도 안에 끝나지 않아 ${signal ?? "SIGTERM"} 로 죽였다(시간 초과)`
          : signal
            ? `신호 ${signal} 로 끝났다(종료 코드 없음)`
            : `실행하지 못했다: ${error.message}`;
        reject(new Error(`sponge ${args.join(" ")} — ${how}\n--- stdout ---\n${stdout.slice(0, 2000)}\n--- stderr ---\n${stderr.slice(0, 2000)}`));
      },
    );
  });
const run = (...args: string[]) => runIn(dataDir, {}, ...args);

describe("sponge bin 디스패치 (실제 진입점)", () => {
  it("U-70 도움말에 gateway 서브커맨드 여섯 개가 있고 daemon은 없다", async () => {
    for (const flag of ["help", "--help"]) {
      const help = await run(flag);
      expect(help.status).toBe(0);
      for (const sub of ["status", "start", "stop", "restart", "install", "uninstall"]) {
        expect(help.stdout).toContain(sub);
      }
      expect(help.stdout).not.toMatch(/daemon/i);
    }
  });

  it("T-2117 --version·-v 는 빌드 식별 값 한 줄을 내고 0 으로 끝나며 데이터 폴더를 만들지 않는다", async () => {
    const freshDir = path.join(dataDir, "version-untouched");
    for (const flag of ["--version", "-v"]) {
      const result = await runIn(freshDir, {}, flag);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^\S+\n$/);
      expect(result.stdout.startsWith(SPONGE_VERSION)).toBe(true);
      expect(result.stderr).toBe("");
    }
    expect(fs.existsSync(freshDir)).toBe(false);
  });

  it("U-69 sponge daemon은 알 수 없는 명령이다 (별칭 없음)", async () => {
    for (const args of [["daemon"], ["daemon", "install"], ["daemon", "status"], ["daemon", "uninstall"]]) {
      const result = await run(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("알 수 없는 명령: daemon");
      expect(result.stdout).toBe("");
    }
  });

  it("gateway 서브커맨드가 핸들러로 라우팅된다", async () => {
    const bogus = await run("gateway", "bogus");
    expect(bogus.status).toBe(1);
    expect(bogus.stderr).toContain("Usage: sponge gateway");

    const status = await run("gateway", "status");
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("실행 중 아님");
    expect(status.stdout).toContain(path.join(dataDir, "logs", "gateway.log"));
  });

  it("S-79 도움말의 setup 설명이 실행 방식을 말한다", async () => {
    const help = await run("help");
    expect(help.stdout).toMatch(/setup .*실행 방식/);
  });

  it("T-368 E1 도움말의 Config: 줄이 SPONGE_DATA_DIR 아래 실제 설정 파일을 보인다", async () => {
    const configFile = path.join(dataDir, "config", "sponge.config.json");
    for (const [env, flag] of [[{}, "--help"], [{}, "help"], [{ LC_ALL: "en_US.UTF-8" }, "--help"]] as const) {
      const help = await runIn(dataDir, env, flag);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain(configFile);
      expect(help.stdout).not.toContain("~/.sponge/config");
    }
  });

  it("T-368 E2 알 수 없는 명령의 도움말(stderr)도 같은 설정 파일 경로를 보인다", async () => {
    const unknown = await run("daemon");
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain(path.join(dataDir, "config", "sponge.config.json"));
    expect(unknown.stderr).not.toContain("~/.sponge/config");
    expect(unknown.stdout).toBe("");
  });

  it("S-77 TTY가 없는 sponge setup은 Gateway를 건드리지 않고 1로 끝난다", async () => {
    const result = await run("setup");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("대화형 터미널이 필요합니다");
  });

  it("T-2319 TTY 없는 첫 chat 은 이유를 알리고 1로 끝나며 첫 프로젝트·Gateway 로 넘어가지 않는다", async () => {
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-nosetup-"));
    // provider 가 하나라도 env 로 켜져 있으면 위자드가 필요 없다 — 전부 지운다.
    const noProvider = Object.fromEntries(
      [...PROVIDER_DESCRIPTORS.flatMap((descriptor) => descriptor.keyEnvName ?? []), "CLAUDE_CODE_PROVIDER"].map((name) => [name, undefined]),
    );
    try {
      const result = await runIn(freshDir, noProvider, "chat");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("대화형 터미널이 필요합니다");
      expect(result.stdout + result.stderr).not.toContain("Gateway 시작");
      expect(result.stdout + result.stderr).not.toContain(spongeText("ko").entry.firstProjectChoice.trim().split("\n").at(-1)!);
      for (const left of ["run/gateway.pid", "projects", "config/sponge.config.json"]) expect(fs.existsSync(path.join(freshDir, left)), left).toBe(false);
    } finally {
      // 판정이 회귀하면 분리된 Gateway 가 남는다 — 같은 데이터 폴더·포트로 내린다.
      await runIn(freshDir, noProvider, "gateway", "stop");
    }
  });

  describe("출력의 언어 — 설정, 없으면 OS 로캘", () => {
    const HANGUL = /[가-힣]/;
    const english = { LC_ALL: "en_US.UTF-8" };
    const english_ = english;
    const withConfig = (config: string): string => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-locale-"));
      fs.mkdirSync(path.join(dir, "config"));
      fs.writeFileSync(path.join(dir, "config", "sponge.config.json"), config);
      return dir;
    };

    it("T15 설정 파일이 없으면 OS 로캘의 언어로 도움말이 나온다", async () => {
      const en = await runIn(dataDir, english, "--help");
      expect(en.status).toBe(0);
      expect(en.stdout).toContain("Usage: sponge <command>");
      expect(en.stdout).toContain("Run the setup wizard");
      expect(HANGUL.test(en.stdout + en.stderr)).toBe(false);

      const ko = await runIn(dataDir, {}, "--help");
      expect(ko.status).toBe(0);
      expect(ko.stdout).toContain("설치 위자드를 실행합니다");
      // 두 언어의 도움말은 줄 수가 같다.
      expect(en.stdout.split("\n")).toHaveLength(ko.stdout.split("\n").length);
    });

    it("T16 설정 파일이 깨졌어도 도움말과 알 수 없는 명령 안내는 그대로 끝난다", async () => {
      const broken = withConfig("{ not json");
      const help = await runIn(broken, english, "--help");
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage: sponge <command>");
      expect(help.stderr).toBe("");

      const unknown = await runIn(broken, english, "daemon");
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain("[sponge] Unknown command: daemon");
      expect(unknown.stderr).not.toMatch(/\n\s+at /);
    });

    it("T17 설정의 language 가 OS 로캘보다 앞선다", async () => {
      const en = await runIn(withConfig('{"language":"en"}'), {}, "--help");
      expect(en.status).toBe(0);
      expect(HANGUL.test(en.stdout)).toBe(false);

      const ko = await runIn(withConfig('{"language":"ko"}'), english, "--help");
      expect(ko.status).toBe(0);
      expect(ko.stdout).toContain("설치 위자드를 실행합니다");
    });

    it("T-43 터미널 없이 띄운 sponge setup 의 안내는 위자드가 시작할 언어다 — 저장된 설정, 없으면 OS 로캘", async () => {
      // ① 저장된 language: en (OS 로캘은 한국어)
      const saved = await runIn(withConfig('{"language":"en"}'), {}, "setup");
      expect(saved.status).toBe(1);
      expect(saved.stderr).toContain("[sponge] Setup error: An interactive terminal is required.");
      expect(HANGUL.test(saved.stderr)).toBe(false);

      // ② 설정 없음 + 한국어 로캘 — 옮기기 전의 문장 그대로
      const korean = await runIn(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-locale-")), {}, "setup");
      expect(korean.status).toBe(1);
      expect(korean.stderr).toContain(
        "[sponge] 설정 오류: 대화형 터미널이 필요합니다. 비대화형 환경에서는 환경변수로 API 키를 직접 설정하세요.\n" +
          // T-137 appended the five openai-chat vendors' key names, T-149 the two anthropic-messages ones.
          "  ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY" +
            ", MINIMAX_API_KEY, KIMI_API_KEY\n",
      );

      // ③ 설정 없음 + 영어 로캘
      const english = await runIn(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-locale-")), english_, "setup");
      expect(english.status).toBe(1);
      expect(english.stderr).toContain("[sponge] Setup error: An interactive terminal is required.");
      expect(HANGUL.test(english.stderr)).toBe(false);
      // 세 경우 모두 위자드 화면은 그려지지 않는다.
      for (const result of [saved, korean, english]) expect(result.stdout).toBe("");
    });

    it("T-52 깨진 설정 안내는 OS 로캘의 언어로 나온다 — 설정을 읽을 수 없으므로", async () => {
      const broken = withConfig('{"providers": {"anthropic": {"apiKey": sk-canary-ZZZZ9999');
      const noKeys = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, GOOGLE_API_KEY: undefined };
      const en = await runIn(broken, { ...english_, ...noKeys }, "setup");
      expect(en.status).toBe(1);
      expect(en.stderr).toContain("[sponge] The config file is broken, so the setup wizard is not started");
      expect(en.stderr).toContain("JSON syntax error");
      expect(HANGUL.test(en.stderr)).toBe(false);
      expect(en.stderr).not.toContain("canary");

      const ko = await runIn(broken, noKeys, "setup");
      expect(ko.status).toBe(1);
      expect(ko.stderr).toContain("설정 파일이 깨져 있어 설치 위자드를 시작하지 않습니다");
      expect(ko.stderr).not.toContain("canary");

      const status = await runIn(broken, { ...english_, ...noKeys }, "gateway", "status");
      expect(status.stdout).toContain("⚠ The config file is corrupt, so the Gateway does not start");
      expect(HANGUL.test(status.stdout)).toBe(false);
    });

    it("T18 영어 설정의 gateway status·알 수 없는 서브커맨드에 한글이 없다", async () => {
      const status = await runIn(dataDir, english, "gateway", "status");
      expect(status.status).toBe(0);
      expect(status.stdout).toContain("[sponge] Gateway: not running · session mode");
      expect(status.stdout).toContain(path.join(dataDir, "logs", "gateway.log"));
      expect(HANGUL.test(status.stdout + status.stderr)).toBe(false);

      const bogus = await runIn(dataDir, english, "gateway", "bogus");
      expect(bogus.status).toBe(1);
      expect(bogus.stderr).toContain("[sponge] Unknown gateway subcommand: bogus");
      expect(HANGUL.test(bogus.stderr)).toBe(false);
    });
  });

  describe("깨진 설정 파일 — 위자드를 시작하지 않는다", () => {
    const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-dispatch-corrupt-"));
    fs.mkdirSync(path.join(corruptDir, "config"));
    fs.writeFileSync(
      path.join(corruptDir, "config", "sponge.config.json"),
      '{"version":1,"providers":{"anthropic":{"apiKey":"sk-canary-ZZZZ9999"}},"channels":',
    );
    // 키 env가 있으면 위자드가 필요 없으므로(경고 후 진행) 지운다.
    const noKeys = { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GOOGLE_API_KEY: "" };

    it.each(["setup", "chat"])("sponge %s는 안내를 내고 1로 끝나며 Gateway를 띄우지 않는다", async (command) => {
      const result = await runIn(corruptDir, noKeys, command);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("설치 위자드를 시작하지 않습니다");
      expect(result.stderr).toContain(path.join(corruptDir, "config", "sponge.config.json"));
      expect(result.stderr).toContain("JSON 문법 오류");
      expect(result.stderr + result.stdout).not.toContain("canary");
      expect(result.stderr).not.toContain("대화형 터미널이 필요합니다");
      expect(result.stderr).not.toContain("Gateway 시작");
      expect(fs.existsSync(path.join(corruptDir, "gateway.pid"))).toBe(false);
    });
  });
});
