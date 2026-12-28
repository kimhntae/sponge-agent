/**
 * 키 모양 검사의 수용한 한계 (T-2359) — `src/core/security/credential-patterns.ts` 머리 주석 `## Accepted limits` 의
 * 줄(K1…)마다 **지금 놓친다는 사실**을 고정한다.
 *
 * 줄마다 한 쌍이다: 한계 케이스(놓친다)와 대조 케이스(같은 방법으로 부르면 목록의 모양은 잡는다). 대조가 있어야 검사를
 * 잘못 불러 저절로 통과하는 테스트가 되지 않는다.
 *
 * 한계 케이스가 실패하면 한계가 닫힌 것이다 — 이 표와 머리 주석의 줄을 같은 PR 에서 뺀다. 새로 찾은 놓치는 모양은
 * 머리 주석 `## What the scan covers` 대로 줄과 케이스를 하나씩 더한다.
 *
 * 머리 주석의 K 번호와 이 표의 `id` 가 1:1 인지는 `test/tooling/core/security/credential-scan-limits.test.ts` 가 본다.
 * 키는 전부 지어낸 글자이고 조각을 이어 만든다.
 */
import { describe, expect, it } from "vitest";
import { buildOnChunkWrapper } from "../../../../src/adapters/providers/_common/chunk-wrapper.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import {
  CREDENTIAL_CARRY_LENGTH,
  maskCredentials,
  scanForCredentials,
} from "../../../../src/core/security/credential-patterns.js";

const BODY = "aB3dE5fG7h".repeat(3);
const GITLAB = ["glpat", BODY].join("-");
const LONG_GAP = " ".repeat(CREDENTIAL_CARRY_LENGTH + 1);

/** 글 하나를 통째로 검사한다 — 탐지와 가림이 같은 답을 내야 한다. */
function wholeText(text: string): string | undefined {
  const name = scanForCredentials(text);
  const { masked, patterns } = maskCredentials(text);
  expect(patterns).toEqual(name === undefined ? [] : [name]);
  if (name === undefined) expect(masked).toBe(text);
  else expect(masked).not.toContain(BODY);
  return name;
}

/** 실제 답 조각 경로로 흘린다. `stopped` 는 run 을 멈춘 패턴 이름, `sent` 는 그때까지 나간 조각이다. */
function stream(chunks: readonly string[]): { sent: string[]; stopped: unknown } {
  const sent: string[] = [];
  const onChunk = buildOnChunkWrapper(new CredentialMonitor(), (text) => sent.push(text))!;
  try {
    for (const chunk of chunks) onChunk(chunk);
  } catch (error: unknown) {
    expect(error).toMatchObject({ name: "CredentialDetectedError" });
    return { sent, stopped: (error as { patternName: unknown }).patternName };
  }
  return { sent, stopped: undefined };
}

type LimitRow = {
  readonly id: string;
  readonly shape: string;
  /** 지금 놓치는 모양. */
  readonly missed: () => void;
  /** 같은 방법으로 부른, 잡는 모양. */
  readonly caught: () => void;
};

const LIMITS: readonly LimitRow[] = [
  {
    id: "K1",
    shape: "패턴 목록에 없는 모양",
    missed: () => expect(wholeText(`key=${["zzpat", BODY].join("-")} 끝`)).toBeUndefined(),
    caught: () => expect(wholeText(`key=${GITLAB} 끝`)).toBe("gitlab_token"),
  },
  {
    id: "K2",
    shape: "바꿔 적은 키 — base64, 글자 사이 띄우기",
    missed: () => {
      expect(wholeText(`key=${Buffer.from(GITLAB).toString("base64")} 끝`)).toBeUndefined();
      expect(wholeText(`key=${[...GITLAB].join(" ")} 끝`)).toBeUndefined();
    },
    caught: () => expect(wholeText(`key=${GITLAB} 끝`)).toBe("gitlab_token"),
  },
  {
    id: "K3",
    shape: "답에서 키를 완성한 조각보다 앞선 조각은 이미 나갔다",
    missed: () => {
      const head = GITLAB.slice(0, 12);
      expect(stream([head, GITLAB.slice(12)])).toEqual({ sent: [head], stopped: "gitlab_token" });
    },
    caught: () => expect(stream([GITLAB])).toEqual({ sent: [], stopped: "gitlab_token" }),
  },
  {
    id: "K4",
    shape: "`Bearer` 뒤 공백이 조각을 잇는 길이를 넘는다",
    missed: () => {
      const chunks = ["Bearer", LONG_GAP, BODY];
      expect(stream(chunks)).toEqual({ sent: chunks, stopped: undefined });
    },
    caught: () => {
      expect(stream(["Bearer", " ", BODY])).toEqual({ sent: ["Bearer", " "], stopped: "bearer_token" });
      // 놓치는 까닭은 패턴이 아니라 잇는 길이다 — 글이 통째로 오면 잡는다.
      expect(wholeText(`Bearer${LONG_GAP}${BODY}`)).toBe("bearer_token");
    },
  },
];

describe("T-2359 키 모양 검사의 수용한 한계", () => {
  it.each(LIMITS)("$id 놓친다: $shape", ({ missed }) => {
    missed();
  });

  it.each(LIMITS)("$id 대조 — 같은 방법으로 목록의 모양은 잡는다", ({ caught }) => {
    caught();
  });
});
