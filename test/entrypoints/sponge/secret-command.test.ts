// T-2430 I2~I11 — `sponge secret set|list|rm` 의 판단과 문구, 가려진 입력, 멈출 예약 찾기. 저장은 임시 폴더의 전용 파일이다.
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerKeyEnvNames } from "../../../src/contracts/providers/descriptor.js";
import { findKnownSecret } from "../../../src/contracts/secrets/secret-name.js";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import { secretText } from "../../../src/core/secrets/secret-text.js";
import { findSecretDependents } from "../../../src/entrypoints/sponge/commands/secret-dependents.js";
import { runSecretCommand, type SecretCommandDeps } from "../../../src/entrypoints/sponge/commands/secret.js";
import { readMaskedLine } from "../../../src/entrypoints/sponge/masked-input.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import { mergeAliases } from "../../../src/platform/config/model-alias.js";
import { SecretSources } from "../../../src/platform/config/secret-sources.js";
import { openStoredSecrets } from "../../../src/platform/secrets/open-stored-secrets.js";
import { FakeSecurity, leaks } from "../../helpers/fake-security.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const VALUE = "FAKE-SECRET-command-1";
const TEXT = secretText("ko");
let dir: string;
let layout: DataLayout;
let security: FakeSecurity;
beforeEach(() => {
  dir = makeTempDir("secret-command-");
  layout = dataLayout(dir);
  fs.mkdirSync(layout.stateDir, { recursive: true });
  security = new FakeSecurity();
  for (const name of [...providerKeyEnvNames(), "TELEGRAM_BOT_TOKEN", "BRAVE_API_KEY"]) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupDir(dir);
});

/** 명령 하나를 돌린다. `typed` 는 가려진 입력, `answer` 는 확인 질문의 답(`null` = Ctrl+C). */
async function run(
  args: string[],
  options: Partial<Pick<SecretCommandDeps, "interactive" | "place" | "locale" | "dependents">> & {
    typed?: string | null;
    answer?: string | null;
    config?: Record<string, unknown>;
  } = {},
) {
  const { typed = VALUE, answer = "y", config = {}, ...rest } = options;
  const stored = openStoredSecrets({ layout, runSecurity: security.run });
  let out = "";
  const write = (text: string): void => void (out += text);
  const askHidden = vi.fn(async () => typed);
  const ask = vi.fn(async (question: string) => {
    write(question);
    return answer;
  });
  const code = await runSecretCommand(args, {
    locale: "ko",
    stored,
    sources: new SecretSources(config, stored),
    place: "file",
    configPath: layout.configFile,
    valuesFile: layout.secretValuesFile,
    interactive: true,
    askHidden,
    ask,
    dependents: () => ({ jobs: [], incomplete: false }),
    stdout: write,
    stderr: write,
    ...rest,
  });
  if (typed) expect(leaks(out, typed)).toBe(false);
  return { code, out, askHidden, ask };
}
const listed = (): string[] =>
  fs.existsSync(layout.secretListFile)
    ? (JSON.parse(fs.readFileSync(layout.secretListFile, "utf-8")) as { secrets: { name: string }[] }).secrets.map((s) => s.name)
    : [];

describe("sponge secret set (T-2430)", () => {
  it("넣은 값을 보관하고 자리와 언제부터 쓰이는지를 말한다", async () => {
    const first = await run(["set", "provider.anthropic"]);
    expect([first.code, listed()]).toEqual([0, ["provider.anthropic"]]);
    expect(first.out).toContain(layout.secretValuesFile);
    expect(first.out).toContain(TEXT.applies.firstProvider);
    expect((await run(["set", "provider.anthropic"], { typed: "FAKE-SECRET-2" })).out).toContain(TEXT.applies.replaced);
    expect((await run(["set", "telegram.bot-token"])).out).toContain(TEXT.applies.telegram);
    expect((await run(["set", "search.brave"])).out).toContain(TEXT.applies.search);
  });

  it("설정에 남은 같은 값과, 꺼져 있는 업체를 알린다", async () => {
    const left = await run(["set", "provider.anthropic"], { config: { providers: { anthropic: { apiKey: "FAKE-OLD" } } } });
    expect(left.out).toContain(TEXT.configUnused(layout.configFile));
    expect(leaks(left.out, "FAKE-OLD")).toBe(false);
    const off = await run(["set", "provider.anthropic"], { config: { providers: { anthropic: { enabled: false } } } });
    expect([off.code, off.out.includes(TEXT.switchedOff)]).toEqual([0, true]);
  });

  it("I2 터미널이 아니면 묻지도 저장하지도 않는다", async () => {
    const r = await run(["set", "provider.anthropic"], { interactive: false });
    expect([r.code, r.askHidden.mock.calls.length, listed()]).toEqual([1, 0, []]);
    expect(r.out).toBe(TEXT.needsTerminal);
  });

  it.each([[["set", "provider.anthropic", VALUE]], [["set", `provider.anthropic=${VALUE}`]]])(
    "I3 명령줄에 적은 값은 저장하지 않고 폐기하라고 한다 (%j)",
    async (args) => {
      const r = await run(args);
      expect([r.code, r.out, listed()]).toEqual([1, TEXT.valueOnCommandLine, []]);
    },
  );

  it.each([VALUE, "NOTION_API_KEY", "ANTHROPIC_API_KEY"])("I4·I5 받지 않는 이름은 되풀이하지 않고 받는 이름을 보인다 (%s)", async (name) => {
    const r = await run(["set", name]);
    expect([r.code, r.askHidden.mock.calls.length, listed()]).toEqual([1, 0, []]);
    expect(r.out).not.toContain(name);
    expect(r.out).toContain("provider.anthropic");
    expect(r.out).toContain("스킬");
  });

  it.each([null, "", "   ", "FAKE SECRET", "FAKE\nSECRET", "a".repeat(1025)])("I6 멈췄거나 못 쓰는 입력이면 옛 값이 그대로다 (%#)", async (typed) => {
    await run(["set", "provider.anthropic"]);
    const before = fs.readFileSync(layout.secretValuesFile, "utf-8");
    expect((await run(["set", "provider.anthropic"], { typed })).code).toBe(1);
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).toBe(before);
  });

  it("A4 깨진 값 파일은 덮어쓰지 않고 경로와 벗어나는 법을 말한다", async () => {
    fs.writeFileSync(layout.secretValuesFile, "{ broken");
    const r = await run(["set", "provider.anthropic"]);
    expect([r.code, r.out.includes(TEXT.valuesFileBroken(layout.secretValuesFile))]).toEqual([1, true]);
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).toBe("{ broken");
  });

  it("A5 목록을 새로 시작했으면 그렇다고 말한다", async () => {
    fs.writeFileSync(layout.secretListFile, "{ broken");
    expect((await run(["set", "provider.anthropic"])).out).toContain("보관 목록이 깨져 있어 옆으로 옮기고");
  });
});

describe("sponge secret list (T-2430 I7)", () => {
  it("자리·상태·쓰이는 출처를 보이고, 못 읽은 것이 있어도 나머지를 보인다", async () => {
    await run(["set", "provider.anthropic"]);
    await run(["set", "provider.openai"], { place: "keychain" });
    await run(["set", "telegram.bot-token"]);
    fs.writeFileSync(
      layout.secretValuesFile,
      JSON.stringify({ version: 1, values: [{ name: "provider.anthropic", alias: "default", value: VALUE }] }),
    );
    security.locked = true;
    vi.stubEnv("BRAVE_API_KEY", "FAKE-SECRET-env");
    const r = await run(["list"], { config: { providers: { openai: { apiKey: "FAKE-OLD" } } } });
    expect(r.code).toBe(0);
    const block = (name: string) => r.out.slice(r.out.indexOf(name)).split("\n")[1];
    expect(block("provider.anthropic")).toContain("전용 파일 · 상태: 있음 · 지금 쓰이는 값: 보관한 값");
    expect(block("provider.openai")).toContain("macOS 키체인 · 상태: 읽지 못함 · 지금 쓰이는 값: 설정 파일");
    expect(block("telegram.bot-token")).toContain("상태: 비어 있음 · 지금 쓰이는 값: 없음");
    expect(r.out).toContain("sponge secret set telegram.bot-token");
    expect(block("search.brave")).toContain("BRAVE_API_KEY");
    expect(leaks(r.out, "FAKE-SECRET-env") || leaks(r.out, "FAKE-OLD")).toBe(false);
  });

  it("아무것도 없으면 넣는 법을, 목록이 깨졌으면 그 사실을 말한다", async () => {
    expect((await run(["list"])).out).toBe(TEXT.listEmpty);
    fs.writeFileSync(layout.secretListFile, "{ broken");
    const broken = await run(["list"]);
    expect([broken.code, broken.out.includes("보관 목록을 읽지 못했습니다")]).toEqual([0, true]);
  });
});

describe("sponge secret rm (T-2430 I8·I9)", () => {
  const dependents = () => ({ defaultModel: "anthropic/x", jobs: [{ name: "아침 요약", project: "daily" }], incomplete: false });

  it("I8 멈출 예약과 기본 모델을 보이고, 확인해야 지운다", async () => {
    await run(["set", "provider.anthropic"]);
    for (const answer of ["n", "", null]) {
      const kept = await run(["rm", "provider.anthropic"], { answer, dependents });
      expect(kept.out).toContain("아침 요약");
      expect(kept.out).toContain("anthropic/x");
      expect(listed(), String(answer)).toEqual(["provider.anthropic"]);
    }
    const r = await run(["rm", "provider.anthropic"], { dependents });
    expect([r.code, listed()]).toEqual([0, []]);
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).not.toContain(VALUE);
  });

  it("I8 대신 쓰일 값이 있으면 그 자리를 말하고 멈춘다고 하지 않는다", async () => {
    await run(["set", "provider.anthropic"]);
    vi.stubEnv("ANTHROPIC_API_KEY", "FAKE-SECRET-env");
    const r = await run(["rm", "provider.anthropic"], { answer: "n", dependents });
    expect(r.out).toContain("환경 변수 ANTHROPIC_API_KEY");
    expect(r.out).not.toContain("아침 요약");
  });

  it("Q9 터미널이 아니면 지우지 않고, 보관하지 않은 이름은 없다고 한다", async () => {
    await run(["set", "provider.anthropic"]);
    expect((await run(["rm", "provider.anthropic"], { interactive: false })).code).toBe(1);
    expect(listed()).toEqual(["provider.anthropic"]);
    const none = await run(["rm", "provider.openai"]);
    expect([none.code, none.out]).toEqual([1, TEXT.notStored("provider.openai")]);
  });

  it("I9 지우지 못하면 지웠다고 하지 않고 목록에 남는다", async () => {
    await run(["set", "provider.openai"], { place: "keychain" });
    security.locked = true;
    const r = await run(["rm", "provider.openai"]);
    expect([r.code, listed()]).toEqual([1, ["provider.openai"]]);
    expect(r.out).not.toContain(TEXT.removed("provider.openai"));
  });
});

describe("없는 명령과 문구 (T-2430 I10·I11)", () => {
  it("I10 값 보기·내보내기·확인 건너뛰기는 없다", async () => {
    await run(["set", "provider.anthropic"]);
    for (const args of [[], ["get", "provider.anthropic"], ["show"], ["export"], ["list", "--show"], ["rm", "provider.anthropic", "--yes"], ["rm", "--yes", "provider.anthropic"]]) {
      expect((await run(args)).code, args.join(" ")).toBe(1);
    }
    expect(listed()).toEqual(["provider.anthropic"]);
  });

  it("I11 두 언어의 문구가 말하는 sponge secret 명령은 모두 실제로 있는 명령이다", () => {
    for (const locale of ["ko", "en"] as const) {
      const raw = JSON.stringify(CATALOGS[locale].secret);
      const subs = [...raw.matchAll(/sponge secret ([a-z]+|<[a-z|]+>)/g)].flatMap((m) => m[1]!.replace(/[<>]/g, "").split("|"));
      expect(subs.length).toBeGreaterThan(3);
      expect(new Set(subs)).toEqual(new Set(["set", "list", "rm"]));
    }
  });
});

describe("멈출 예약 찾기 (T-2430 I8)", () => {
  const job = (name: string, extra: object) => ({
    id: name, name, schedule: { kind: "cron", expr: "0 9 * * *" }, message: "m", sessionKey: `cron:${name}`, ...extra,
  });
  const write = (project: string, content: string): void => {
    const file = layout.projectState(project).cronFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const find = (name: string, defaultModel?: string) =>
    findSecretDependents(findKnownSecret(name)!, { layout, defaultModel, aliases: mergeAliases({ modelAliases: { mine: "groq:llama" } }) });

  it("업체는 예약의 모델(없으면 기본 모델), Telegram 은 결과를 보낼 곳으로 가린다", () => {
    write("daily", JSON.stringify({ version: 2, jobs: [
      job("own", { model: "openai:gpt-x" }),
      job("inherits", {}),
      job("alias", { model: "sonnet" }),
      job("own alias", { model: "mine" }),
      job("telegram", { model: "gemini-3-pro", origin: { channelType: "telegram", sessionKey: "telegram:1" } }),
    ] }));
    const names = (secret: string, model?: string) => find(secret, model).jobs.map((each) => each.name);
    expect(names("provider.openai", "claude-x")).toEqual(["own"]);
    expect(names("provider.anthropic", "claude-x")).toEqual(["inherits", "alias"]);
    expect(names("provider.groq")).toEqual(["own alias"]);
    expect(names("telegram.bot-token")).toEqual(["telegram"]);
    expect(names("search.brave", "claude-x")).toEqual([]);
    expect(find("provider.anthropic", "claude-x")).toMatchObject({ defaultModel: "claude-x", incomplete: false });
  });

  it("읽지 못한 예약 파일이 있으면 다 보지 못했다고 한다", () => {
    write("daily", "{ broken");
    expect(find("provider.anthropic")).toEqual({ jobs: [], incomplete: true });
  });
});

describe("가려진 입력 (T-2430 I1·I6)", () => {
  function terminal() {
    const raw: boolean[] = [];
    const input = Object.assign(new PassThrough(), { setRawMode: (on: boolean) => raw.push(on) });
    const output = new PassThrough();
    let shown = "";
    output.on("data", (chunk: Buffer) => (shown += chunk.toString()));
    return { raw, input, output, shown: () => shown, ask: () => readMaskedLine({ input, output }, "값: ") };
  }

  it("친 글자를 보이지 않고, 지우기와 방향키를 다루고, 끝나면 터미널을 되돌린다", async () => {
    const t = terminal();
    const asked = t.ask();
    t.input.write("FAKE-X");
    t.input.write("\u007f\u001b[D");
    t.input.write("1\r");
    expect(await asked).toBe("FAKE-1");
    expect(t.shown()).toBe("값: \n");
    expect(t.raw).toEqual([true, false]);
  });

  it.each(["\u0003", "\u0004", "FAKE\u0003\r"])("Ctrl+C·Ctrl+D 는 멈춤이고 터미널을 되돌린다 (%j)", async (keys) => {
    const t = terminal();
    const asked = t.ask();
    t.input.write(keys);
    expect(await asked).toBeNull();
    expect(t.raw).toEqual([true, false]);
  });

  it("입력이 끊겨도 되돌리고, 여러 줄을 붙여 넣으면 줄바꿈이 남아 거부된다", async () => {
    const ended = terminal();
    const asked = ended.ask();
    ended.input.end();
    expect(await asked).toBeNull();
    expect(ended.raw).toEqual([true, false]);
    const pasted = terminal();
    const lines = pasted.ask();
    pasted.input.write("FAKE-1\nFAKE-2\n");
    expect(await lines).toBe("FAKE-1\nFAKE-2");
  });
});
