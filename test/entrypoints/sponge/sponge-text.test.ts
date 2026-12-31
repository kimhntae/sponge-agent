/**
 * T-130 C-38 — `sponge --help` 의 provider env 줄을 기술자로 채운 결과가 리팩토링 전 렌더(기준값 `copy.help`)와
 * 열 정렬 공백까지 글자 그대로 같다.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { HANGUL } from "../../helpers/copy-leaves.js";

const baseline = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../fixtures/provider-layer-baseline.json"), "utf8"),
) as { copy: Record<"ko" | "en", { needsTty: string; help: string }> };

/**
 * T-137 added five keyed providers after Google. Their help lines are the Google line with the env name and
 * label swapped, so the baseline stays the reference for everything else, letter for letter.
 */
const T137_PROVIDERS = [
  ["OPENROUTER_API_KEY", "OpenRouter"],
  ["DEEPSEEK_API_KEY", "DeepSeek"],
  ["GROQ_API_KEY", "Groq"],
  ["TOGETHER_API_KEY", "Together AI"],
  ["FIREWORKS_API_KEY", "Fireworks AI"],
  // T-149 appended the two anthropic-messages vendors after them.
  ["MINIMAX_API_KEY", "MiniMax"],
  ["KIMI_API_KEY", "Kimi Coding"],
] as const;
/** T-2433: the env line names the stored value too, since the store is read first. One line per keyed provider in the baseline. */
const T2433_KEY_ORDER = [
  ["(설정 파일에 없을 때)", "(보관한 값도 설정 파일의 값도 없을 때)"],
  ["(used when the config file has none)", "(used when none is stored and the config file has none)"],
] as const;
function withKeyOrder(help: string): string {
  const [old, now] = T2433_KEY_ORDER.find(([was]) => help.includes(was))!;
  expect(help.split(old)).toHaveLength(4);
  return help.replaceAll(old, now);
}

function withT137Lines(help: string): string {
  const lines = help.split("\n");
  const at = lines.findIndex((l) => l.startsWith("  GOOGLE_API_KEY "));
  expect(at).toBeGreaterThan(0);
  const google = lines[at]!;
  const added = T137_PROVIDERS.map(([env, label]) =>
    google.replace("GOOGLE_API_KEY".padEnd(17), env.padEnd(17)).replace("Google ", `${label} `),
  );
  return [...lines.slice(0, at + 1), ...added, ...lines.slice(at + 1)].join("\n");
}

/**
 * T-331 rewrote the `project new` line (it never ran an interview). The baseline keeps the pre-T-130 render,
 * so the old line is swapped here — exactly once — and everything else still compares letter for letter.
 */
const T331_PROJECT_NEW = {
  ko: {
    old: "  project new <name> 인터뷰 위저드로 새 프로젝트를 만듭니다",
    new: ["  project new <name> [설명…]", `${" ".repeat(20)}새 프로젝트를 바로 만듭니다 — 묻지 않으며, 이름 뒤 글은 설명이 됩니다`],
  },
  en: {
    old: "  project new <name> Create a project with the interview wizard",
    new: [
      "  project new <name> [description…]",
      `${" ".repeat(20)}Create a project at once — no questions; text after the name becomes its description`,
    ],
  },
} as const;
function withProjectNew(help: string, locale: "ko" | "en"): string {
  const { old, new: replacement } = T331_PROJECT_NEW[locale];
  const lines = help.split("\n");
  // S-03: the baseline holds the old line exactly once — a changed baseline fails here, not silently.
  expect(lines.filter((l) => l === old)).toHaveLength(1);
  const at = lines.indexOf(old);
  expect(at).toBeGreaterThan(0);
  return [...lines.slice(0, at), ...replacement, ...lines.slice(at + 1)].join("\n");
}

/**
 * T-1201 added the `doctor` line right after the `security audit` flags line. The baseline predates it, so the
 * line is inserted here — after the flags line, which the baseline holds exactly once.
 */
const T1201_DOCTOR = {
  ko: {
    after: "                    플래그: --json, --fix",
    line: "  doctor            설정 파일의 틀린 항목·읽지 못하는 파일·없는 도구 이름·실행 중인 Gateway 의 문제를 점검하고 고칠 방법을 알려 줍니다 (읽기만)",
  },
  en: {
    after: "                    Flags: --json, --fix",
    line: "  doctor            Check the config file for wrong entries, files that cannot be read, names of tools that do not exist, and problems the running Gateway reports, and say how to fix them (read-only)",
  },
} as const;
function withDoctor(help: string, locale: "ko" | "en"): string {
  const { after, line } = T1201_DOCTOR[locale];
  const lines = help.split("\n");
  expect(lines.filter((l) => l === after)).toHaveLength(1);
  const at = lines.indexOf(after);
  return [...lines.slice(0, at + 1), line, ...lines.slice(at + 1)].join("\n");
}

/**
 * T-2117 added the `--version, -v` line as the last command, right after the `gateway <install|uninstall>`
 * description. The baseline predates it, so the line is inserted here after that description line.
 */
const T2117_VERSION = {
  ko: {
    after: "                    Gateway를 OS 서비스로 등록·제거합니다 — 상시 모드 (launchd · systemd --user)",
    line: "  --version, -v     빌드 버전을 한 줄로 보여 주고 끝납니다 (설치본은 0.1.0 같은 버전, 소스 폴더는 커밋이 붙은 값)",
  },
  en: {
    after: "                    Register or remove the Gateway as an OS service — always-on mode (launchd · systemd --user)",
    line: "  --version, -v     Print the build version on one line and exit (a release prints a version like 0.1.0; a source checkout adds the commit)",
  },
} as const;
function withVersion(help: string, locale: "ko" | "en"): string {
  const { after, line } = T2117_VERSION[locale];
  const lines = help.split("\n");
  expect(lines.filter((l) => l === after)).toHaveLength(1);
  const at = lines.indexOf(after);
  return [...lines.slice(0, at + 1), line, ...lines.slice(at + 1)].join("\n");
}

/**
 * T-2329 renamed the audit's `--fix` to `--how-to-fix` (it never fixed anything). The baseline keeps the old name, so the
 * flags line is swapped here — it is there exactly once.
 */
const T2329_FLAGS = {
  ko: { old: T1201_DOCTOR.ko.after, new: "                    플래그: --json, --how-to-fix" },
  en: { old: T1201_DOCTOR.en.after, new: "                    Flags: --json, --how-to-fix" },
} as const;
function withHowToFix(help: string, locale: "ko" | "en"): string {
  const { old, new: replacement } = T2329_FLAGS[locale];
  const lines = help.split("\n");
  expect(lines.filter((l) => l === old)).toHaveLength(1);
  return lines.map((l) => (l === old ? replacement : l)).join("\n");
}

/** The path the baseline render printed — passing it keeps the letter-for-letter comparison (T-368). */
const BASELINE_CONFIG_FILE = "~/.sponge/config/sponge.config.json";

/** T-2430 added `secret` right before `security audit`. */
const T2430_SECRET = {
  ko: "API 키·봇 토큰을 가려진 입력으로 받아 보관하고, 목록을 보거나 지웁니다",
  en: "Stores API keys and bot tokens with hidden input, lists them, or removes one",
} as const;
function withSecret(help: string, locale: "ko" | "en"): string {
  const lines = help.split("\n");
  const at = lines.findIndex((l) => l.startsWith("  security audit "));
  expect(at).toBeGreaterThan(0);
  return [...lines.slice(0, at), "  secret <set|list|rm>", `${" ".repeat(20)}${T2430_SECRET[locale]}`, ...lines.slice(at)].join("\n");
}

describe("T-130 sponge 도움말 렌더", () => {
  it("C-38 help 렌더 결과 = 기준값 copy (ko·en) + T-137 provider 5줄 + T-149 2줄 + T-331 project new 두 줄 + T-1201 doctor 한 줄 + T-2117 --version 한 줄 + T-2329 플래그 이름 + T-2430 secret 두 줄 + T-2433 키 순서", () => {
    expect(spongeText("ko").help(BASELINE_CONFIG_FILE)).toBe(
      withSecret(withHowToFix(withVersion(withDoctor(withProjectNew(withT137Lines(withKeyOrder(baseline.copy.ko.help)), "ko"), "ko"), "ko"), "ko"), "ko"),
    );
    expect(spongeText("en").help(BASELINE_CONFIG_FILE)).toBe(
      withSecret(withHowToFix(withVersion(withDoctor(withProjectNew(withT137Lines(withKeyOrder(baseline.copy.en.help)), "en"), "en"), "en"), "en"), "en"),
    );
  });

  it("N11 환경 변수 줄은 보관한 값과 설정 다음이고, 서비스 안내는 설정 파일의 키만 쓴다고 하지 않는다 (T-2433)", () => {
    for (const locale of ["ko", "en"] as const) {
      const copy = CATALOGS[locale].sponge;
      expect(copy.providerEnvLine).toMatch(locale === "ko" ? /보관한 값.*설정 파일/ : /stored.*config file/);
      const line = JSON.stringify(copy).match(/[^·•"]*sponge secret set[^"]*configFile[^"]*/)?.[0] ?? "";
      expect(line).toContain("sponge setup");
    }
  });

  it("T-2329 C12 도움말에 옛 플래그 이름이 없다 (ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      expect(spongeText(locale).help(BASELINE_CONFIG_FILE)).not.toMatch(/--fix/);
    }
  });

  it("T-1201 C14 도움말에 doctor 명령 줄이 있다 (ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      expect(spongeText(locale).help(BASELINE_CONFIG_FILE).split("\n").some((l) => l.startsWith("  doctor "))).toBe(true);
    }
  });

  it("T-331 S-02 project new 는 인터뷰라 하지 않고, 설명 줄이 다른 명령의 설명 열(20칸)에 선다", () => {
    for (const locale of ["ko", "en"] as const) {
      const lines = spongeText(locale).help(BASELINE_CONFIG_FILE).split("\n");
      expect(lines.join("\n")).not.toMatch(/인터뷰|interview/i);
      const at = lines.findIndex((l) => l.startsWith("  project new "));
      expect(lines[at + 1]).toMatch(/^ {20}\S/);
    }
    expect(HANGUL.test(spongeText("en").help(BASELINE_CONFIG_FILE))).toBe(false);
  });
});

describe("T-368 sponge 도움말의 Config: 줄은 넘긴 설정 파일 경로를 보인다", () => {
  it("U1 넘긴 경로가 정확히 한 번 들어가고 자리표시·고정 경로가 남지 않는다 (ko·en)", () => {
    const file = "/tmp/x y/config/sponge.config.json";
    for (const locale of ["ko", "en"] as const) {
      const help = spongeText(locale).help(file);
      expect(help.split(file)).toHaveLength(2);
      expect(help).not.toContain("{{");
      expect(help).not.toContain("~/.sponge");
    }
  });

  it("U2 경로가 든 줄 말고는 기준값 경로로 그린 도움말과 같다 (provider 줄 유지)", () => {
    const file = "/tmp/x y/config/sponge.config.json";
    for (const locale of ["ko", "en"] as const) {
      const moved = spongeText(locale).help(file).split("\n");
      const base = spongeText(locale).help(BASELINE_CONFIG_FILE).split("\n");
      expect(moved).toHaveLength(base.length);
      expect(moved.filter((l) => !l.includes(file))).toEqual(base.filter((l) => !l.includes(BASELINE_CONFIG_FILE)));
    }
  });

  it("U3 $ 가 든 경로도 글자 그대로 들어간다", () => {
    const file = "/tmp/a$&b/config/sponge.config.json";
    expect(spongeText("ko").help(file)).toContain(file);
    expect(spongeText("en").help(file)).toContain(file);
  });
});

describe("T-2357 sponge chat — CLI 를 띄우지 못했다는 줄", () => {
  it("T-2357 CS-8 ko·en 모두 이유를 담은 한 줄", () => {
    const ko = spongeText("ko").chat.cliStartFailed("spawn node EMFILE");
    const en = spongeText("en").chat.cliStartFailed("spawn node EMFILE");
    expect(ko.trimEnd()).toBe("[sponge] 채팅 화면을 띄우지 못했습니다: spawn node EMFILE");
    expect(en.trimEnd()).toMatch(/^\[sponge\] .*: spawn node EMFILE$/);
    expect(en).not.toMatch(HANGUL);
    for (const line of [ko, en]) {
      expect(line).not.toContain("{{");
      expect(line.trimEnd()).not.toContain("\n");
    }
  });
});
