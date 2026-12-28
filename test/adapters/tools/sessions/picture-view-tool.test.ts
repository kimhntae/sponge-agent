/**
 * T-2231 PV — `picture_view`: 누가 어떤 사진을 여는가(세션·대화·프로젝트 세 겹)와 못 여는 이유.
 * 보관소는 임시 폴더의 진짜 것이다. 막히는 사진은 그 보관소에서 읽히는 것을 먼저 확인한다 — 파일이 없어서 통과하지 않게.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPictureViewTool, type PictureViewToolDeps } from "../../../../src/adapters/tools/sessions/picture-view-tool.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { TranscriptEntryShape } from "../../../../src/contracts/runtime.js";
import type { TurnPictureRef } from "../../../../src/contracts/sessions/turn-picture.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { TURN_PICTURE_MAX_AGE_DAYS } from "../../../../src/core/system-jobs/retention.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FileTurnPictureStore } from "../../../../src/platform/pictures/turn-picture-store.js";

const copy = MODEL_COPY.results.pictureView;
const A = normalizeStoreSessionKey("project:a:telegram:direct:1");
const B = normalizeStoreSessionKey("project:b:telegram:direct:1");
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const PNG = { mimeType: "image/png", data: Buffer.from("가 프로젝트의 사진").toString("base64") } as const;

let dir: string;
let store: FileTurnPictureStore;
let records: Record<string, TranscriptEntryShape[]>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "picture-view-"));
  store = new FileTurnPictureStore({ layout: dataLayout(dir), now: () => new Date("2026-12-24T03:04:05.678Z") });
  records = {};
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (refs: TurnPictureRef[], text = "[사진 1장] 이게 뭐야?", runId = "r1"): TranscriptEntryShape => ({
  role: "user",
  runId,
  text,
  pictures: refs,
  at: "2026-12-24T03:04:06.000Z",
});

function setup(over: Partial<PictureViewToolDeps> = {}) {
  const logger = new InMemoryStructuredLogger();
  const load = vi.fn<PictureViewToolDeps["load"]>(over.load ?? (async (key, id) => ({ entries: records[`${key}|${id}`] ?? [], complete: true })));
  const read = vi.fn<PictureViewToolDeps["read"]>(over.read ?? store.read);
  const tool = createPictureViewTool({
    getConversation: () => ({ sessionKey: A, sessionId: "S1" }),
    getTrust: () => OWNER,
    timeZone: "Asia/Seoul",
    logger,
    ...over,
    load,
    read,
  });
  const call = (input: unknown): Promise<unknown> => tool.execute(input, new AbortController().signal);
  const fail = async (input: unknown): Promise<string> => {
    const error: unknown = await call(input).then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(error instanceof Error)) throw new Error("expected the call to reject");
    return error.message;
  };
  return { call, fail, load, read, logger };
}

const notFound = (id: string): string => fillTemplate(copy.notFound, { id });

describe("picture_view — 목록과 열기 (T-2231)", () => {
  it("PV1 id 없이 부르면 글 목록만, 보관소는 읽지 않는다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    const { call, read } = setup();
    const list = await call({});
    expect(list).toBeTypeOf("string");
    expect(list).toContain(`2026-12-24 (Thursday) 12:04 with "[사진 1장] 이게 뭐야?": ${ref.id}`);
    expect(list).toContain(`about ${String(TURN_PICTURE_MAX_AGE_DAYS)} days`);
    expect(read).not.toHaveBeenCalled();
  });

  it("PV1b·PV1c 사진이 없는 대화 — 목록은 없다는 글, id 는 이 대화에 없다", async () => {
    records[`${A}|S1`] = [{ role: "user", runId: "r", text: "글만" }];
    const { call, fail, read } = setup();
    expect(await call({})).toBe(copy.none);
    const id = "2026-12-24/03-04-05-678-00000000.png";
    expect(await fail({ id })).toBe(notFound(id));
    expect(read).not.toHaveBeenCalled();
  });

  it("PV2 목록의 id 로 그 사진이 사용자 사진으로 돌아오고, 글은 한 줄이다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref], `여러\n줄 ${"가".repeat(200)}`)];
    const result = await setup().call({ id: ref.id });
    if (!(result instanceof PictureToolResult)) throw new Error("expected a picture");
    expect(result.shownBy).toBe("user");
    expect(result.pictures).toEqual([PNG]);
    expect(result.text).toBe(
      `Picture ${ref.id}, sent 2026-12-24 (Thursday) 12:04 with "여러 줄 ${"가".repeat(75)}…" — it follows.`,
    );
  });

  it("PV2b 거부로 끝난 run 의 사진은 열리고 그 글은 실리지 않는다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref], "거부된 글"), { role: "assistant", runId: "r1", text: "", cutOff: "refusal" }];
    const result = (await setup().call({ id: ref.id })) as PictureToolResult;
    expect(result.pictures).toEqual([PNG]);
    expect(result.text).toBe(`Picture ${ref.id}, sent 2026-12-24 (Thursday) 12:04 — it follows.`);
  });

  it("PV3 뒤에 압축 씨앗과 많은 턴이 있어도 기록에 있으면 열린다", async () => {
    const ref = await store.save(A, PNG);
    const later = Array.from({ length: 40 }, (_, i): TranscriptEntryShape[] => [
      { role: "user", runId: `n${String(i)}`, text: "다른 이야기" },
      { role: "assistant", runId: `n${String(i)}`, text: "답" },
    ]).flat();
    records[`${A}|S1`] = [line([ref]), { role: "user", runId: "compaction-seed-1", text: "요약" }, { role: "assistant", runId: "compaction-seed-1", text: "요약" }, ...later];
    const { call } = setup();
    expect(await call({})).toContain(ref.id);
    expect(await call({ id: ref.id })).toBeInstanceOf(PictureToolResult);
  });

  it("PV4 대화는 부를 때마다 다시 읽는다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    let sessionId = "S1";
    const { call, fail } = setup({ getConversation: () => ({ sessionKey: A, sessionId }) });
    expect(await call({ id: ref.id })).toBeInstanceOf(PictureToolResult);
    sessionId = "S2";
    expect(await fail({ id: ref.id })).toBe(notFound(ref.id));
  });
});

describe("picture_view — 보안 경계 (T-2231 D1)", () => {
  it("PV5 PM-10 같은 프로젝트의 다른 대화 사진은 이 대화에 없다", async () => {
    const other = await store.save(A, PNG);
    records[`${A}|S2`] = [line([other])];
    records[`${A}|S1`] = [line([await store.save(A, PNG)])];
    expect(await store.read(A, other)).toEqual(PNG);
    const { fail, read } = setup();
    expect(await fail({ id: other.id })).toBe(notFound(other.id));
    expect(read).not.toHaveBeenCalled();
  });

  it("PV6 PM-10 다른 프로젝트의 사진도 같은 문장", async () => {
    const other = await store.save(B, PNG);
    records[`${B}|S1`] = [line([other])];
    expect(await store.read(B, other)).toEqual(PNG);
    const { fail, read } = setup();
    expect(await fail({ id: other.id })).toBe(notFound(other.id));
    expect(read).not.toHaveBeenCalled();
  });

  it("PV7 PM-10 기록이 가리켜도 자기 프로젝트의 보관소에서만 읽는다", async () => {
    const other = await store.save(B, PNG);
    records[`${A}|S1`] = [line([other])];
    expect(await store.read(B, other)).toEqual(PNG);
    const { fail, read } = setup();
    expect(await fail({ id: other.id })).toBe(fillTemplate(copy.removed, { id: other.id, days: TURN_PICTURE_MAX_AGE_DAYS }));
    expect(read.mock.calls).toEqual([[A, { id: other.id }]]);
  });

  it("PV8 PM-06 모양이 틀린 id 는 읽지 않고 같은 문장", async () => {
    records[`${A}|S1`] = [line([await store.save(A, PNG)])];
    const { fail, read } = setup();
    for (const id of ["", "x.png", "../sessions/S1.jsonl", "/etc/passwd", "2026-12-24/../../x.png"]) {
      expect(await fail({ id })).toBe(notFound(id));
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("PV9 PM-16 PM-25 소유자 직접 대화가 아니면 아무것도 읽지 않고 한 줄로 거절한다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    for (const trust of [{ reach: "owner-only", trust: "deferred-owner" }, { reach: "third-party", trust: "third-party" }, NARROWEST_TRUST] as const) {
      const { call, load, read } = setup({ getTrust: () => trust });
      for (const input of [{}, { id: ref.id }, { id: "2026-12-24/03-04-05-678-00000000.png" }]) expect(await call(input)).toBe(copy.ownerOnly);
      expect(load).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("PV11 지금 대화가 없으면 읽지 않는다", async () => {
    const { fail, load, read } = setup({ getConversation: () => undefined });
    expect(await fail({})).toBe(copy.noConversation);
    expect(load).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("picture_view — 못 여는 이유 (T-2231 D4)", () => {
  it("PV10 지워진 사진은 지워졌다고, 날수와 할 일을 함께 답한다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    fs.rmSync(path.join(dataLayout(dir).projectState("a").turnPicturesDir, "2026-12-24"), { recursive: true });
    const { fail, logger } = setup();
    const message = await fail({ id: ref.id });
    expect(message).toContain("no longer kept");
    expect(message).toContain(`about ${String(TURN_PICTURE_MAX_AGE_DAYS)} days`);
    expect(message).toContain("send it again");
    expect(message).toContain("do not guess");
    expect(message).not.toBe(notFound(ref.id));
    expect(message).not.toContain(dir);
    expect(logger.snapshot()).toEqual([]);
  });

  it("PV12·PV13 읽기 오류는 경로 없이 답하고 원인은 로그 한 건", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    const broken = async (): Promise<never> => {
      throw new Error("EACCES: open '/secret/state/x.png'");
    };
    for (const [what, over, inputs] of [
      ["picture", { read: broken }, [{ id: ref.id }]],
      ["record", { load: broken }, [{ id: ref.id }, {}]],
    ] as const) {
      for (const input of inputs) {
        const { fail, logger, read } = setup(over);
        expect(await fail(input)).toBe(copy.readFailed);
        expect(logger.snapshot()).toEqual([
          expect.objectContaining({ level: "warn", event: "picture_view.read_failed", what, error: expect.stringContaining("EACCES") }),
        ]);
        expect(JSON.stringify(logger.snapshot())).not.toContain(PNG.data);
        if (what === "record") expect(read).not.toHaveBeenCalled();
      }
    }
  });
});

describe("picture_view — 못 읽은 기록은 빈 기록이 아니다 (T-2259)", () => {
  /** `records` 의 A|S1 을 읽되 일부를 못 읽었다고 알린다. */
  const partial: PictureViewToolDeps["load"] = async (key, id) => ({ entries: records[`${key}|${id}`] ?? [], complete: false });
  const warned = expect.objectContaining({ level: "warn", event: "picture_view.read_failed", what: "record" });
  const made = "2026-12-24/03-04-05-678-00000000.png";

  it("R1·R2·R6 읽힌 사진이 없으면 목록은 실패다 — 사진이 없다고 답하지 않는다", async () => {
    for (const entries of [[], [{ role: "user", runId: "r", text: "글만" }]] satisfies TranscriptEntryShape[][]) {
      records[`${A}|S1`] = entries;
      const { fail, logger } = setup({ load: partial });
      expect(await fail({})).toBe(copy.readFailed);
      expect(logger.snapshot()).toEqual([warned]);
    }
  });

  it("R3 읽힌 사진은 목록에 주고, 빠졌을 수 있다고 붙인다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    const whole = String(await setup().call({}));
    const { call, logger } = setup({ load: partial });
    const short = String(await call({}));
    expect(short).toContain(ref.id);
    expect(whole).not.toContain(copy.listPartial);
    expect(short.split("\n").filter((l) => l !== copy.listPartial)).toEqual(whole.split("\n"));
    expect(short.split("\n")).toContain(copy.listPartial);
    expect(logger.snapshot()).toEqual([warned]);
  });

  it("R4 읽힌 쪽의 id 는 그대로 열린다", async () => {
    const ref = await store.save(A, PNG);
    records[`${A}|S1`] = [line([ref])];
    const { call, logger } = setup({ load: partial });
    const result = (await call({ id: ref.id })) as PictureToolResult;
    expect(result.pictures).toEqual([PNG]);
    expect(result.text).toBe(((await setup().call({ id: ref.id })) as PictureToolResult).text);
    expect(logger.snapshot()).toEqual([warned]);
  });

  it("R5·R6 PM-10 읽힌 기록에 없는 id 는 어느 것이든 읽기 실패 — 이 대화에 없다고 말하지 않는다", async () => {
    const otherConversation = await store.save(A, PNG);
    const otherProject = await store.save(B, PNG);
    records[`${A}|S2`] = [line([otherConversation])];
    records[`${B}|S1`] = [line([otherProject])];
    for (const id of [made, otherConversation.id, otherProject.id, "x.png"]) {
      const { fail, logger, read } = setup({ load: partial });
      expect(await fail({ id })).toBe(copy.readFailed);
      expect(read).not.toHaveBeenCalled();
      expect(logger.snapshot()).toEqual([warned]);
    }
  });

  it("R7 온전히 읽은 빈 기록은 사진이 없다고 답하고 로그가 없다", async () => {
    const { call, logger } = setup();
    expect(await call({})).toBe(copy.none);
    expect(logger.snapshot()).toEqual([]);
  });

  it("C1 문구는 못 읽은 것을 없는 것으로 전하지 말라고 한다", () => {
    expect(copy.readFailed).toContain("could not be read");
    expect(copy.readFailed).toContain("not that there are none");
    expect(copy.listPartial).toContain("could not be read");
    expect(copy.listPartial).toContain("may be missing");
  });
});
