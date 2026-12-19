/**
 * 완료하지 못한 run 의 실패 문구 (T-1498) — `scripted-gateway.ts` 의 `run()` 이 쓴다.
 *
 * wait 결과를 버리면 멈춘 run 이 뒤쪽의 상관없는 단언에서 실패하고, 어느 단계가 늦었는지 남지 않는다. 그래서 wait 응답
 * 전체와, Gateway 가 **이미 남기는 로그**의 시각을 싣는다. wire 의 `timeout` 은 뜻이 여럿이라(`payloads.ts`) 해석해
 * 이름 붙이지 않는다 — 응답의 `summary` 와 `agent.run.aborted` 의 `reason` 이 가른다.
 *
 * `bash.*`·`tool.*` 에는 runId 가 없어 run 하나로 거르지 않는다. 같은 Gateway 에서 겹친 run 의 줄은 필드로 가른다.
 *
 * 일부러 완료하지 않는 run(대역이 Anthropic 요청을 401 로 답하는 e2e 등)은 `assertRunEndedAs` 로 그 결말을 단언한다
 * (T-1805) — 결말 판정과 실패 문구는 이 파일 한 곳에 둔다.
 */
import type { LogEntry } from "../../src/platform/observability/structured-logger.js";
import type { Frame } from "./gateway-boot.js";

/** run 의 결말을 판정할 때 필요한 사실 — 대역의 요청 수를 모르는 호출부(자체 `fetch` 대역)도 쓴다. */
export interface RunEndFacts {
  readonly runId: string;
  /** `agent.wait` 의 응답 프레임 전체. */
  readonly waited: Frame;
  /** 판정한 시각(ISO). */
  readonly judgedAt: string;
  /** 그 run 을 돌린 앱마다 하나 — 그 앱의 기록을 읽는다. 던질 수 있다(`fileLog`). */
  readonly logSources: ReadonlyArray<() => readonly LogEntry[]>;
}

/** 일부러 완료하지 않는 run 의 기대 결말. */
export interface ExpectedRunEnd {
  readonly status: "error" | "aborted" | "timeout";
  /** 있으면 응답의 `payload.error` 에 이 글자가 들어야 한다(없는 `error` 는 통과시키지 않는다). */
  readonly errorIncludes?: string;
}

export interface RunOutcomeFacts extends RunEndFacts {
  /** 이 run 을 넣은 뒤 대역이 받은 모델 요청 수. */
  readonly requestCount: number;
}

/** 첫 모델 응답은 `provider.`, 셸 시작은 `bash.shell.`, 명령 앞뒤의 뼈대 확인은 `project.skeleton` 으로 보인다. */
const STEP_PREFIXES = ["agent.run.", "bash.", "tool.", "provider.", "project.skeleton"];
const FIELDS_MAX_CHARS = 200;

/** e2e 풀(vmForks)에서는 Node 내장 오류가 `instanceof Error` 가 아니다 — 모양으로 읽는다. */
function messageOf(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
}

/** 진단을 만들다 던지면 원래 실패를 가린다. */
function jsonOf(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return `(JSON 으로 못 옮김: ${messageOf(error)})`;
  }
}

function statusOf(waited: Frame): string | undefined {
  if (waited["ok"] !== true) return undefined;
  const payload = waited["payload"];
  if (typeof payload !== "object" || payload === null || !("status" in payload)) return undefined;
  return typeof payload.status === "string" ? payload.status : undefined;
}

function stepLines(entries: readonly LogEntry[], acceptedIndex: number, judgedAt: string): string[] {
  const startedAt = Date.parse(entries[acceptedIndex]!.at);
  const since = (at: string): string => `+${String(Date.parse(at) - startedAt)}ms`;
  const lines = entries
    .slice(acceptedIndex)
    .filter((entry) => STEP_PREFIXES.some((prefix) => entry.event.startsWith(prefix)))
    .map(({ at, level: _level, event, ...fields }) => `${since(at)} ${at} ${event} ${jsonOf(fields).slice(0, FIELDS_MAX_CHARS)}`);
  return [...lines, `${since(judgedAt)} ${judgedAt} 판정`];
}

function timeline(facts: RunEndFacts): string[] {
  const unreadable: string[] = [];
  let found: string[] | undefined;
  for (const read of facts.logSources) {
    try {
      const entries = read();
      const accepted = entries.findIndex((entry) => entry.event === "agent.run.accepted" && entry["runId"] === facts.runId);
      if (accepted !== -1) found ??= stepLines(entries, accepted, facts.judgedAt);
    } catch (error) {
      unreadable.push(`기록을 읽지 못한 앱: ${messageOf(error)}`);
    }
  }
  return [...unreadable, ...(found ?? ["이 run 의 기록을 찾지 못했다", `${facts.judgedAt} 판정`])];
}

/** 완료(`waited.ok === true` 이고 `payload.status === "ok"`)면 아무것도 하지 않고, 아니면 던진다. */
export function assertRunCompleted(facts: RunOutcomeFacts): void {
  const status = statusOf(facts.waited);
  if (status === "ok") return;
  throw new Error(
    [
      `run ${facts.runId} 이 완료되지 않았다 — 상태 ${status ?? "없음"}, 모델 요청 ${String(facts.requestCount)}건`,
      `agent.wait 응답: ${jsonOf(facts.waited)}`,
      ...timeline(facts),
    ].join("\n"),
  );
}

function errorOf(waited: Frame): string | undefined {
  const payload = waited["payload"];
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return undefined;
  return typeof payload.error === "string" ? payload.error : undefined;
}

/** 기대한 결말(상태, 있으면 `payload.error` 의 글자)이면 아무것도 하지 않고, 아니면 `assertRunCompleted` 와 같은 진단을 실어 던진다. */
export function assertRunEndedAs(facts: RunEndFacts, expected: ExpectedRunEnd): void {
  const status = statusOf(facts.waited);
  const error = errorOf(facts.waited);
  const reasonMatches = expected.errorIncludes === undefined || (error?.includes(expected.errorIncludes) ?? false);
  if (status === expected.status && reasonMatches) return;
  const wanted =
    expected.errorIncludes === undefined ? expected.status : `${expected.status} (이유에 "${expected.errorIncludes}")`;
  throw new Error(
    [
      `run ${facts.runId} 이 예상한 결말로 끝나지 않았다 — 예상 ${wanted}, 상태 ${status ?? "없음"}, 이유 ${error ?? "없음"}`,
      `agent.wait 응답: ${jsonOf(facts.waited)}`,
      ...timeline(facts),
    ].join("\n"),
  );
}
