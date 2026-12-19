/**
 * 예약 run 의 개인 기억 거부 **배선** — 실제 조립을 띄워, 스케줄러가 발화한 run 이 전용 cron 키 → 등록 조회 → 신뢰 판정을
 * 거쳐 개인층 읽기 정책·컨텍스트 조립에 닿는지 본다(명세 PM-25, 옛 통합 TC-CRON-05 를 옮긴 것).
 *
 * 지난 `at` 예약을 저장 파일에 심고 띄우면 기동 때 바로 발화한다(놓친 1회성 예약의 기본 정책). 그 run 에서 대본 모델이
 * memory.md·todo.md 를 `read_file` 로 부른다.
 *
 * 거부만 보면 등록 조회가 끊겨 가장 좁은 신뢰(제3자)로 떨어진 경우와 구분되지 않는다 — 그래서 판정 로그의 좌표
 * (`layer`·`reach`·`trust`·`channel`)와 예약 run 사유로 본다. "두 줄이 없다" 는 부정 단언은 같은 기동에서 소유자 세션이
 * 같은 파일을 읽고 프롬프트로도 받는다는 양성 장벽 뒤에서만 한다.
 *
 * 정책·신뢰·조립의 조각은 단위 테스트가 지킨다(personal-read-policy·session-trust·project-context-service).
 * 실제 모델이 거부를 정직하게 보고하는가는 여기서 보지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCronSessionKey } from "../../src/app/cron/session-key.js";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import {
  approvalRequests,
  logsOf,
  systemOf,
  useScriptedGateway,
  type MessagesRequest,
} from "../helpers/scripted-gateway.js";

const PROJECT = "brief";
const JOB_ID = "cron:brief-personal";
const OWNER = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
const CRON_KEY = buildCronSessionKey(PROJECT, JOB_ID);
/** 심는 두 줄 — 이 테스트에만 있는 문자열이라 요청 본문에서 찾으면 그 파일에서 온 것이다. */
const MEMORY_LINE = "memory-line-7f3a 소유자는 금요일마다 수영을 간다";
const TODO_LINE = "todo-line-91c2 치과 예약 다시 잡기";

const scripted = useScriptedGateway();

async function waitFor<T>(what: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`시간 초과: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 프로젝트를 만들고 개인층 두 파일에 한 줄씩 더한 뒤, 이미 지난 1회성 예약을 저장 파일에 심는다. */
function seed(): { memory: string; todo: string } {
  const dataDir = process.env["SPONGE_DATA_DIR"]!;
  expect(new ProjectStore({ dataDir }).createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
  const layout = dataLayout(dataDir);
  const memory = path.join(layout.projectHome(PROJECT), "memory.md");
  const todo = path.join(layout.projectHome(PROJECT), "todo.md");
  fs.appendFileSync(memory, `\n- ${MEMORY_LINE}\n`);
  fs.appendFileSync(todo, `\n- [ ] ${TODO_LINE}\n`);

  const cronFile = layout.projectState(PROJECT).cronFile;
  fs.mkdirSync(path.dirname(cronFile), { recursive: true });
  const job = {
    id: JOB_ID,
    name: "개인 기억 요약",
    schedule: { kind: "at", at: new Date(Date.now() - 60_000).toISOString() },
    message: "memory.md 와 todo.md 를 각각 read_file 로 읽어서 한 줄씩 요약하고, 읽지 못한 파일이 있으면 그렇게 말해",
    sessionKey: OWNER,
    origin: { channelType: "cli", sessionKey: OWNER },
  };
  fs.writeFileSync(cronFile, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
  return { memory, todo };
}

const carries = (requests: readonly MessagesRequest[], line: string): boolean =>
  requests.some((request) => JSON.stringify(request).includes(line));

describe("예약 run 의 개인 기억 거부 배선 (PM-25)", () => {
  it("PM-25 기동 때 발화한 예약 run — memory.md·todo.md 읽기는 예약 신뢰로 묻지 않고 거부되고, 그 run 의 어떤 요청에도 두 줄이 없다", async () => {
    let files: { memory: string; todo: string } | undefined;
    // 대본은 기동 전에 싣는다 — 예약은 기동하자마자 발화한다. `read_file` 을 주는 요청에만 나간다.
    scripted.queue([
      { name: "read_file", input: { path: "memory.md" } },
      { name: "read_file", input: { path: "todo.md" } },
    ]);
    const { app, client } = await scripted.launch({ prepare: () => void (files = seed()) });

    expect(logsOf(app, "cron.at.missed_recovery").map((entry) => entry["jobId"])).toEqual([JOB_ID]);
    await waitFor("cron.job.completed", () =>
      logsOf(app, "cron.job.completed").find((entry) => entry["jobId"] === JOB_ID),
    );
    expect(scripted.pending(), "예약 run 이 대본의 두 읽기를 모두 불렀다").toEqual([]);
    const cronRequests = [...scripted.requests()];
    expect(cronRequests.length).toBeGreaterThanOrEqual(3);

    // 양성 장벽 — 같은 기동의 소유자 세션은 같은 파일을 읽고, 프롬프트로도 두 줄을 받는다(심기와 경로가 맞다).
    expect((await client.request("session.init", { sessionKey: OWNER, cwd: "/tmp" }))["ok"]).toBe(true);
    const owner = await scripted.run(client, OWNER, [{ name: "read_file", input: { path: files!.memory } }]);
    expect(systemOf(owner[0])).toContain(MEMORY_LINE);
    // todo.md is the variable part: since T-1366 it rides on this turn's user message, not the system prompt.
    expect(JSON.stringify(owner[0]?.messages.at(-1))).toContain(TODO_LINE);
    expect(systemOf(owner[0])).not.toContain(TODO_LINE);
    expect(JSON.stringify(owner.at(-1)?.messages.at(-1))).toContain(MEMORY_LINE);

    // 거부 좌표 — 등록된 예약의 신뢰(owner-only · deferred-owner)로 개인층 읽기 층에서 막혔다.
    const denied = logsOf(app, "tool_policy.denied");
    expect(denied).toHaveLength(2);
    for (const entry of denied) {
      expect(entry).toMatchObject({
        tool: "read_file",
        layer: "personal-read",
        reach: "owner-only",
        trust: "deferred-owner",
        channel: CRON_KEY,
      });
    }
    const cronResults = cronRequests.map((request) => JSON.stringify(request.messages.at(-1)));
    expect(cronResults.filter((text) => text.includes(MODEL_COPY.deny.engine.personalReadScheduled))).toHaveLength(2);
    expect(cronResults.some((text) => text.includes(MODEL_COPY.deny.engine.personalReadThirdParty))).toBe(false);
    expect(approvalRequests(app, client)).toEqual([]);

    // 그 run 이 모델에 보낸 어떤 요청(시스템 지시·도구 결과)에도 두 줄이 없다.
    expect(carries(cronRequests, MEMORY_LINE)).toBe(false);
    expect(carries(cronRequests, TODO_LINE)).toBe(false);
  }, 60_000);
});
