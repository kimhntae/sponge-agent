/**
 * `setup-wizard-owner-claim-process.test.ts` 가 자식 프로세스로 띄우는 스크립트 (T-1806). 테스트가 아니다.
 *
 * 실제 `runSetupWizard` 와 grammy 를 루프백 가짜 서버에 붙이고, stdin·stdout 만 터미널처럼 보이게 한다. 처리 안 된 거부를 잡는
 * 리스너를 **걸지 않는다** — 운영처럼, 하나라도 있으면 Node 가 오류를 출력하고 이 프로세스를 끝낸다.
 *
 * 사용: `node --import tsx owner-claim-child.ts <code-stop|esc-stop|errors|pending> <임시 폴더>`
 */
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setupText } from "../../src/adapters/channels/cli/components/setup/setup-text.js";
import { runSetupWizard } from "../../src/adapters/channels/cli/setup-wizard.js";
import { createTelegramClaimBot } from "../../src/adapters/channels/telegram/claim-bot.js";
import { telegramSetupDescriptor } from "../../src/adapters/channels/telegram/setup-descriptor.js";
import type { SetupEnvironment } from "../../src/core/setup/run-mode.js";
import { claimCodeFrom } from "../../src/core/setup/owner-claim.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakeFailure } from "./fake-telegram-api.js";
import { openTestSetup } from "./open-setup.js";
import { IDLE_CLAIM_PAUSE } from "./setup-gateway-port.js";

/** 시나리오를 끝까지 마쳤다는 표시. 이것이 없으면 중간에 꺼진 것이다. */
const END_MARK = "OWNER-CLAIM-CHILD-END";
const [scenario, dir] = process.argv.slice(2);
if (!scenario || !dir) throw new Error("시나리오와 폴더가 필요하다");

const text = setupText("ko");
const ENTER = "\r";
const ESC = "\u001B";
const CTRL_C = "\u0003";
const OWNER = 7_123_456_789;

const api = await startFakeTelegramApi({ username: "my_sponge_bot" });
const configPath = path.join(dir, "sponge.config.json");
const savedOwner = scenario === "pending" ? { ownerId: 4242 } : {};
fs.writeFileSync(
  configPath,
  JSON.stringify({
    version: 1,
    language: "ko",
    providers: { claudecode: { enabled: true } },
    defaultModel: "cc-haiku",
    channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: FAKE_TOKEN, ...savedOwner } },
  }),
);

const stdin = new PassThrough();
Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
Object.assign(process.stdout, { isTTY: true, columns: 110, rows: 50 });

/** 마지막으로 무엇을 본 뒤의 출력. 다음 화면을 앞 화면과 헷갈리지 않게 `press` 때마다 비운다. */
let shown = "";
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
  shown += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  return realWrite(chunk, ...rest);
}) as typeof process.stdout.write;

const see = (wanted: string) => api.until(`화면: ${wanted}`, () => shown.includes(wanted));
const press = (keys: string) => {
  shown = "";
  stdin.write(keys);
};

let attempts = 0;
const randomBytes = (size: number): Uint8Array => {
  attempts += 1;
  return new Uint8Array(size).fill(attempts);
};
/** n 번째 코드가 보이고 폴링이 시작될 때까지 기다린다. */
async function waitForCode(n: number): Promise<string> {
  const code = claimCodeFrom(new Uint8Array(5).fill(n));
  await see(`${code.slice(0, 4)}-${code.slice(4)}`);
  await api.until("폴링", () => api.isPolling());
  return code;
}

const environment: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };
const wizard = runSetupWizard({
  configPath,
  openSetup: async (from) => (await openTestSetup(from)).start,
  gateway: {
    probe: async () => environment,
    apply: async () => ({ mode: "session", gateway: { state: "off" }, gatewayLogPath: "" }),
    ...IDLE_CLAIM_PAUSE,
  },
  listBuiltinSkills: async () => [],
  channelSetup: telegramSetupDescriptor,
  createClaimBot: (token) => createTelegramClaimBot(token, api.root),
  randomBytes,
}).then(
  () => "done",
  (err: unknown) => (err instanceof Error ? err.message : "unknown"),
);

for (const wanted of ["(●)", text.welcomeHint, text.provider.title, text.model.title, text.tools.title, text.skills.title]) {
  await see(wanted);
  press(ENTER);
}
await see(text.channel.title);

/** `stop()` 이 마지막에 보내는 확정 요청만 끊는다. */
const failStop = () => api.fail("getUpdates", { when: (payload) => payload["limit"] === 1, with: "drop" });

if (scenario === "code-stop") {
  press(ENTER);
  const code = await waitForCode(1);
  failStop();
  api.say({ chatId: OWNER }, code);
  await see(text.claim.confirm.question);
  await see(String(OWNER));
  await see(text.claim.confirm.stopFailed);
} else if (scenario === "esc-stop") {
  press(ENTER);
  await waitForCode(1);
  failStop();
  press(ESC);
  await see(text.channel.title);
  await api.until("끊긴 확정 요청", () => api.calls("getUpdates").some((r) => r.outcome === "dropped"));
  api.clearFailures();
  press(ENTER);
  await waitForCode(2);
} else if (scenario === "errors") {
  const { unauthorized, conflict } = TELEGRAM_ERRORS;
  const cases: [string, FakeFailure["with"], string][] = [
    ["getMe", "drop", "Network request for 'getMe' failed!"],
    ["getMe", unauthorized, "Call to 'getMe' failed! (401: Unauthorized)"],
    ["deleteWebhook", "drop", "Network request for 'deleteWebhook' failed!"],
    ["getUpdates", "drop", "Network request for 'getUpdates' failed!"],
    ["getUpdates", unauthorized, "Call to 'getUpdates' failed! (401: Unauthorized)"],
    ["getUpdates", conflict, "Call to 'getUpdates' failed! (409: Conflict"],
  ];
  for (const [method, failure, message] of cases) {
    // 폴링이 끊기면 마지막 확정 요청도 같은 규칙에 걸려 끊긴다 — 오류 하나만 보이고 위자드는 그대로다.
    api.fail(method, { with: failure });
    press(attempts === 0 ? ENTER : ESC);
    if (attempts > 0) {
      await see(text.channel.title);
      press(ENTER);
    }
    await see(message);
    await see(text.claim.retryHint);
    api.clearFailures();
    press(ENTER);
    await waitForCode(attempts + 1);
  }
} else if (scenario === "pending") {
  api.say({ chatId: 5151 }, "밀린 글");
  press("e");
  await see(text.channel.tokenPrompt);
  press(FAKE_TOKEN);
  await see("❯");
  press(ENTER);
  await see(text.editHint);
  api.fail("getWebhookInfo", { with: "drop", times: 1 });
  api.fail("getWebhookInfo", { with: TELEGRAM_ERRORS.unauthorized, times: 1 });
  press(ENTER);
  await see("Network request for 'getWebhookInfo' failed!");
  press(ENTER);
  await see("Call to 'getWebhookInfo' failed! (401: Unauthorized)");
  press(ENTER);
  await see(text.claim.backlog(1));
  if (api.calls("getUpdates").length > 0) throw new Error("Enter 전에 폴링했다");
  press(ENTER);
  await waitForCode(1);
} else {
  throw new Error(`모르는 시나리오: ${scenario}`);
}

// 실패한 요청의 거부가 "처리 안 됨" 으로 알려질 시간을 준다. 여기서 꺼지면 끝 표시가 나오지 않는다.
api.clearFailures();
await new Promise((resolve) => setTimeout(resolve, 300));
press(CTRL_C);
const ended = await wizard;
await api.until("남은 요청", () => !api.requests.some((r) => r.outcome === "pending"));
for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
await api.close();
process.stderr.write(`${END_MARK} ${scenario} ${ended}\n`);
// 실제 stdin 은 쓰지 않았다. 남은 핸들이 없어도 ink 의 정리를 기다리지 않고 끝낸다.
process.exit(0);
