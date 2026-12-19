/**
 * 옮기기(D4)의 자리 분류 — 키만으로 본인·토픽·채널을 정한다. 모르는 자리는 좁은 쪽(본인 아님).
 */
import { describe, expect, it } from "vitest";
import { createSeatClassifier } from "../../../../src/entrypoints/gateway/assembly/seat-class.js";

const OWNER = 777;

describe("createSeatClassifier", () => {
  const classify = createSeatClassifier({ telegram: OWNER });

  it("CLI main 자리는 본인 대화, 채널 cli", () => {
    expect(classify("project:daily:cli:main")).toEqual({ kind: "owner-direct", pinned: false, channel: "cli" });
  });

  it("소유자 Telegram 1:1 은 본인 대화, 그 안의 토픽은 본인 대화지만 자기 대화 고정(pinned)", () => {
    expect(classify(`project:daily:tg:${OWNER}`)).toEqual({ kind: "owner-direct", pinned: false, channel: "telegram" });
    expect(classify(`project:news:tg:${OWNER}:topic:5`)).toEqual({ kind: "owner-direct", pinned: true, channel: "telegram" });
  });

  it("PM-15 그룹방·타인 1:1 은 제3자", () => {
    expect(classify("project:daily:tg:-1001234")).toEqual({ kind: "third-party", pinned: false, channel: "telegram" });
    expect(classify("project:daily:tg:555")).toEqual({ kind: "third-party", pinned: false, channel: "telegram" });
  });

  it("PM-15 cron·하위 에이전트 키는 키 종류대로, 본인이 아니다", () => {
    expect(classify("project:daily:cron:job-1").kind).toBe("cron");
    expect(classify("project:daily:subagent:abc").kind).toBe("subagent");
  });

  it("소유자 id 가 없으면 어떤 Telegram 자리도 본인 대화가 아니다", () => {
    expect(createSeatClassifier({})(`project:daily:tg:${OWNER}`).kind).toBe("third-party");
  });

  it("비정규 표기 키도 정규형으로 읽는다", () => {
    expect(classify("  Project:Daily:CLI:Main ").kind).toBe("owner-direct");
  });

  it("그 밖의 키는 제3자·채널 system", () => {
    expect(classify("project:daily:other:thing")).toEqual({ kind: "third-party", pinned: false, channel: "system" });
  });
});
