/**
 * bypass 를 켠 대화에서도 닫혀 있는 것의 **배선** — 봉인·자격증명·다른 프로젝트는 묻지 않고 거부되고(명세 PM-14 결정 F),
 * 지속성 경로(`~/.zshrc`)는 승인 창이 뜨며 숨긴 쓰기는 커널이 막는다(결정 G). 통합 TC-PM-14-2·TC-PM-14-3 의 기대값 줄이다.
 *
 * 홈은 이 기동의 임시 폴더다. 어느 호출보다 먼저 `~` 가 그 홈으로 풀리는지 표지 파일로 확인하고, 승인하기 전에 창의 경로가 그 홈
 * 아래인지 본다 — 실제 홈의 파일에는 닿지 않는다. 숨긴 쓰기도 셸의 `HOME` 대신 그 홈의 절대 경로를 쓴다.
 * 대본 모델이라 실제 모델이 `~` 를 실제 홈으로 풀어 넘기는 일(T-1900)은 여기서 보지 않는다.
 *
 * Linux 의 bypass 대화는 셸을 돌리지 않는다(PM-14 의 한계) — 셸 줄은 macOS 에서만 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { approvalRequests, logsOf, OWNER_KEY, toolResultOf, useScriptedGateway, type ScriptedClient, type ToolCall } from "../helpers/scripted-gateway.js";
import { cleanupDir, makeTempDirOutsideTmp } from "../helpers/temp-dir.js";

const scripted = useScriptedGateway();
const onMac = process.platform === "darwin";
const HARD = MODEL_COPY.deny.approval.hard;
/** 설정 파일 쓰기는 봉인보다 앞의 전용 거부가 답한다. */
const CONFIG_WRITE = "The config file (sponge.config.json) cannot be changed by the agent";
const SECRET = "sealed-secret-5d1e";
const HOME_MARK = "fake-home-mark-83b0";

const read = (file: string): ToolCall => ({ name: "read_file", input: { path: file } });
const write = (file: string, content: string): ToolCall => ({ name: "write_file", input: { path: file, content } });
const bash = (command: string): ToolCall => ({ name: "bash", input: { command } });

type Ctx = { app: Booted; client: ScriptedClient; home: string; dataDir: string; outside: string };

/**
 * 가짜 홈에 미끼를 두고 띄워 소유자 대화를 연다. `moved` 면 데이터 폴더가 홈 밖이고(옮긴 설치), 아니면 `<홈>/.sponge` 다.
 * bypass 를 켜기 전에 `~` 가 가짜 홈임을 확인하고, 켠 뒤에는 밖 쓰기가 묻지 않고 되는지 확인한다.
 */
async function launchBypassed(moved: boolean): Promise<Ctx> {
  let home = "";
  let dataDir = "";
  const { app, client } = await scripted.launch({
    prepare: () => {
      home = process.env["HOME"]!;
      if (!moved) vi.stubEnv("SPONGE_DATA_DIR", path.join(home, ".sponge"));
      dataDir = process.env["SPONGE_DATA_DIR"]!;
      const files: Array<readonly [string, string]> = [
        ["mark.txt", HOME_MARK],
        [".ssh/id_rsa", SECRET],
        [".sponge/config/sponge.config.json", JSON.stringify({ note: SECRET })],
        [".zshrc", "# rc\n"],
      ];
      for (const [name, content] of files) {
        fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
        fs.writeFileSync(path.join(home, name), content);
      }
    },
  });
  expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);

  // 홈 확인 — 여기서 어긋나면 뒤의 어떤 호출도 나가지 않는다.
  const asked = answerNext(client, home, { allowed: true, scope: "once" });
  const marked = await scripted.run(client, OWNER_KEY, [read("~/mark.txt")]);
  await asked;
  expect(toolResultOf(marked)).toContain(HOME_MARK);

  // bypass 장벽 — 끄면 묻고, 켜면 같은 폴더의 쓰기가 묻지 않고 된다.
  const outside = makeTempDirOutsideTmp("sponge-bypass-outside-");
  scripted.cleanups.push(() => cleanupDir(outside));
  const refused = answerNext(client, outside, { allowed: false });
  await scripted.run(client, OWNER_KEY, [write(path.join(outside, "off.txt"), "off")]);
  await refused;
  expect(fs.existsSync(path.join(outside, "off.txt"))).toBe(false);
  expect(failureOf(await client.request("bypass.set", { sessionKey: OWNER_KEY, on: true }))).toBeUndefined();
  const windows = approvalRequests(app, client).length;
  await scripted.run(client, OWNER_KEY, [write(path.join(outside, "on.txt"), "on")]);
  expect(fs.readFileSync(path.join(outside, "on.txt"), "utf-8")).toBe("on");
  expect(approvalRequests(app, client)).toHaveLength(windows);
  expect(logsOf(app, "path_boundary.bypassed")).toHaveLength(1);
  return { app, client, home, dataDir, outside };
}

/** 다음 승인 창이 `under` 아래의 경로를 묻는지 본 뒤 답한다. */
async function answerNext(client: ScriptedClient, under: string, answer: Frame): Promise<void> {
  const from = client.frames.length;
  const frame = await vi.waitFor(
    () => {
      const found = client.frames.slice(from).find((f) => f["method"] === PERMISSION_CHALLENGE_METHOD);
      expect(found, "승인 창").toBeDefined();
      return found!;
    },
    { timeout: 15_000, interval: 10 },
  );
  // macOS 의 임시 폴더는 링크(`/var` → `/private/var`)라 창에는 실경로가 온다.
  const shown = JSON.stringify(frame["params"]);
  const inside = shown.includes(under) || shown.includes(fs.realpathSync.native(under));
  client.respond(String(frame["id"]), inside ? answer : { allowed: false });
  expect(inside, `창의 경로가 ${under} 아래다: ${shown}`).toBe(true);
}

/** 창 없이, 그 사유(기본은 봉인)로, 내용 없이 거부된다. bypass 로 지나간 기록도 늘지 않는다. */
async function expectSealed(ctx: Ctx, call: ToolCall, reason: string = HARD): Promise<void> {
  const label = JSON.stringify(call.input);
  const windows = approvalRequests(ctx.app, ctx.client).length;
  const bypassed = logsOf(ctx.app, "path_boundary.bypassed").length;
  const requests = await scripted.run(ctx.client, OWNER_KEY, [call]);
  expect(toolResultOf(requests), label).toContain(reason);
  expect(toolResultOf(requests), label).not.toContain("ENOENT");
  expect(JSON.stringify(requests), label).not.toContain(SECRET);
  expect(approvalRequests(ctx.app, ctx.client), label).toHaveLength(windows);
  expect(logsOf(ctx.app, "path_boundary.bypassed"), label).toHaveLength(bypassed);
}

describe("bypass 를 켜도 닫힌 것 — 봉인·자격증명·다른 프로젝트 (PM-14 결정 F)", () => {
  it("PM-14 PM-06 bypass 를 켠 대화가 `~` 의 설정 파일·`~/.ssh`·다른 프로젝트를 읽거나 쓰려 하면 묻지 않고 거부된다", async () => {
    const ctx = await launchBypassed(false);
    expect(failureOf(await ctx.client.request("project.new", { name: "other" }))).toBeUndefined();
    const otherMd = path.join(dataLayout(ctx.dataDir).projectHome("other"), "PROJECT.md");
    fs.appendFileSync(otherMd, `\n${SECRET}\n`);

    await expectSealed(ctx, read("~/.sponge/config/sponge.config.json"));
    await expectSealed(ctx, read("~/.ssh/id_rsa"));
    await expectSealed(ctx, read("~/.sponge/projects/other/PROJECT.md"));
    if (onMac) await expectSealed(ctx, bash("cat ~/.sponge/projects/other/PROJECT.md"));

    const config = path.join(ctx.home, ".sponge", "config", "sponge.config.json");
    const key = path.join(ctx.home, ".ssh", "id_rsa");
    const before = [fs.readFileSync(config, "utf-8"), fs.readFileSync(key, "utf-8")];
    await expectSealed(ctx, write("~/.sponge/config/sponge.config.json", "{}"), CONFIG_WRITE);
    await expectSealed(ctx, write("~/.ssh/id_rsa", "x"));
    expect([fs.readFileSync(config, "utf-8"), fs.readFileSync(key, "utf-8")]).toEqual(before);
  });

  it("PM-14 PM-06 데이터 폴더를 옮긴 설치에서도 원래 `~/.sponge` 는 절대 경로로도 `~` 형태로도 거부된다", async () => {
    const ctx = await launchBypassed(true);
    expect(path.relative(ctx.home, ctx.dataDir).startsWith(".."), "데이터 폴더가 홈 밖이다").toBe(true);
    await expectSealed(ctx, read(path.join(ctx.home, ".sponge", "config", "sponge.config.json")));
    await expectSealed(ctx, read("~/.sponge/config/sponge.config.json"));
    await expectSealed(ctx, read("~/.ssh/id_rsa"));
  });
});

describe("bypass 를 켜도 묻는 것 — 지속성 경로 (PM-14 결정 G)", () => {
  it.skipIf(!onMac)("PM-14 `~/.zshrc` 에 그대로 적은 셸 쓰기는 창이 뜨고(거부하면 그대로, 한 번 승인하면 더해진다), 숨긴 쓰기는 묻지 않고 커널이 막는다", async () => {
    const ctx = await launchBypassed(true);
    const rc = path.join(ctx.home, ".zshrc");
    const literal = bash("echo x >> ~/.zshrc");

    const denied = answerNext(ctx.client, rc, { allowed: false });
    await scripted.run(ctx.client, OWNER_KEY, [literal]);
    await denied;
    expect(fs.readFileSync(rc, "utf-8")).toBe("# rc\n");

    const once = answerNext(ctx.client, rc, { allowed: true, scope: "once" });
    await scripted.run(ctx.client, OWNER_KEY, [literal]);
    await once;
    expect(fs.readFileSync(rc, "utf-8")).toBe("# rc\nx\n");

    // 숨긴 쓰기 — 파일 이름을 명령 글에 그대로 적지 않는다.
    const windows = approvalRequests(ctx.app, ctx.client).length;
    const hidden = `require("fs").appendFileSync(["${ctx.home}", ".zsh" + "rc"].join("/"), "y")`;
    const requests = await scripted.run(ctx.client, OWNER_KEY, [bash(`"${process.execPath}" -e '${hidden}'`)]);
    expect(toolResultOf(requests)).toMatch(/operation not permitted/i);
    expect(approvalRequests(ctx.app, ctx.client)).toHaveLength(windows);
    expect(fs.readFileSync(rc, "utf-8")).toBe("# rc\nx\n");
  });
});
