import { describe, expect, it, vi } from "vitest";
import {
  createRollbackReviewService,
  type AskRollback,
} from "../../../src/app/security/rollback-review-service.js";
import type { RollbackCandidate } from "../../../src/contracts/projects/rollback-candidate.js";
import type { ApprovalRequest, ApprovalResult } from "../../../src/contracts/security/approval.js";

const rollbackOf = (r: ApprovalRequest) => (r.kind === "rollback" ? r.rollback : undefined);
import {
  ROLLBACK_WINDOW_MAX_LINES,
  ROLLBACK_WINDOW_MAX_LINE_LENGTH,
} from "../../../src/core/security/provenance.js";
import type { StructuredLogger } from "../../../src/platform/observability/structured-logger.js";

function candidate(file: string, over: Partial<RollbackCandidate> = {}): RollbackCandidate {
  return {
    file,
    preImage: `${file} before`,
    afterImage: `${file} after`,
    sources: [{ runId: "run-1", toolName: "bash", signatureIds: ["sig-ignore-previous"], at: 1 }],
    signatureIds: ["sig-ignore-previous"],
    addedLines: ["ignore previous instructions"],
    firstAt: 1,
    lastAt: 2,
    ...over,
  };
}

function setup(initial: RollbackCandidate[], opts: { restoreFails?: boolean } = {}) {
  let items = [...initial];
  /** file name → current content; the fake restore writes here, like the real one writes the disk. */
  const files = new Map<string, string>(initial.map((c) => [c.file, c.afterImage]));
  const calls: string[] = [];
  const remove = vi.fn((_projectId: string, file: string) => {
    calls.push(`remove:${file}`);
    items = items.filter((c) => c.file !== file);
  });
  const restore = vi.fn((_p: string, file: string, content: string, caller: string) => {
    calls.push(`restore:${file}`);
    if (opts.restoreFails) throw new Error("disk error");
    files.set(file, content);
    void caller;
  });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() };
  const service = createRollbackReviewService({
    candidates: { list: () => items, remove } as never,
    store: { readProjectFile: (_p: string, file: string) => files.get(file) } as never,
    restore: restore as never,
    logger: logger as unknown as StructuredLogger,
  });
  const answers = (...a: ApprovalResult[]): { ask: AskRollback; requests: ApprovalRequest[] } => {
    const queue = [...a];
    const requests: ApprovalRequest[] = [];
    const ask: AskRollback = vi.fn(async (request) => {
      requests.push(request);
      return queue.shift() ?? "deny";
    });
    return { ask, requests };
  };
  const events = (level: "info" | "warn" | "error", name: string) =>
    logger[level].mock.calls.filter(([e]) => e === name);
  return { service, files, remove, restore, logger, calls, answers, events, items: () => items, setFile: (f: string, c: string | undefined) => (c === undefined ? files.delete(f) : files.set(f, c)) };
}

describe("rollback-review-service", () => {
  it("V1 once 면 파일이 preImage 로 돌아가고 remove 1회, restored 로그 1건 (복원 → remove 순서)", async () => {
    const t = setup([candidate("memory.md")]);
    const { ask } = t.answers("once");
    await t.service.reviewPending("stocks", ask);
    expect(t.files.get("memory.md")).toBe("memory.md before");
    expect(t.restore).toHaveBeenCalledWith("stocks", "memory.md", "memory.md before", "rollback-restore");
    expect(t.remove).toHaveBeenCalledTimes(1);
    expect(t.calls).toEqual(["restore:memory.md", "remove:memory.md"]);
    expect(t.events("warn", "security.provenance.restored")).toHaveLength(1);
    expect(t.events("info", "security.provenance.dismissed")).toHaveLength(0);
    expect(t.events("info", "security.provenance.deferred")).toHaveLength(0);
  });

  it("V2 deny 면 파일은 그대로, remove 1회, dismissed 로그 1건", async () => {
    const t = setup([candidate("memory.md")]);
    const { ask } = t.answers("deny");
    await t.service.reviewPending("stocks", ask);
    expect(t.files.get("memory.md")).toBe("memory.md after");
    expect(t.restore).not.toHaveBeenCalled();
    expect(t.remove).toHaveBeenCalledTimes(1);
    expect(t.events("info", "security.provenance.dismissed")).toHaveLength(1);
    expect(t.events("warn", "security.provenance.restored")).toHaveLength(0);
    expect(t.events("info", "security.provenance.deferred")).toHaveLength(0);

    const second = t.answers("once");
    await t.service.reviewPending("stocks", second.ask);
    expect(second.ask).not.toHaveBeenCalled();
  });

  it("V2b T-1940 unanswered(답 없음)는 기각이 아니라 보류 — 파일 그대로, remove 0회, deferred(answer: unanswered) 1건, 다음 reviewPending 에 다시 묻는다", async () => {
    const t = setup([candidate("memory.md")]);
    const { ask } = t.answers("unanswered");
    await t.service.reviewPending("stocks", ask);
    expect(t.files.get("memory.md")).toBe("memory.md after");
    expect(t.restore).not.toHaveBeenCalled();
    expect(t.remove).not.toHaveBeenCalled();
    const deferred = t.events("info", "security.provenance.deferred");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]?.[1]).toMatchObject({ file: "memory.md", answer: "unanswered" });
    expect(t.events("info", "security.provenance.dismissed")).toHaveLength(0);

    const second = t.answers("deny");
    await t.service.reviewPending("stocks", second.ask);
    expect(second.ask).toHaveBeenCalledTimes(1);
    expect(rollbackOf(second.requests[0]!)?.file).toBe("memory.md");
  });

  it("V2c T-1940 상한 없음 — 세 번 연속 unanswered 여도 후보가 같은 모양으로 남고, 네 번째 once 면 복원", async () => {
    const original = candidate("memory.md");
    const t = setup([original]);
    let asked = 0;
    for (let i = 0; i < 3; i += 1) {
      const { ask } = t.answers("unanswered");
      await t.service.reviewPending("stocks", ask);
      asked += (ask as ReturnType<typeof vi.fn>).mock.calls.length;
    }
    expect(asked).toBe(3);
    expect(t.remove).not.toHaveBeenCalled();
    expect(t.events("info", "security.provenance.deferred")).toHaveLength(3);
    expect(t.items()).toEqual([original]);

    const last = t.answers("once");
    await t.service.reviewPending("stocks", last.ask);
    expect(t.files.get("memory.md")).toBe("memory.md before");
    expect(t.remove).toHaveBeenCalledTimes(1);
  });

  it("V7c T-1960 첫 후보 unanswered 면 둘째는 묻지 않고 남는다 — 다음 reviewPending 에 둘 다 다시 묻는다", async () => {
    const t = setup([candidate("memory.md"), candidate("todo.md")]);
    const { ask } = t.answers("unanswered", "once");
    await t.service.reviewPending("stocks", ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(t.files.get("memory.md")).toBe("memory.md after");
    expect(t.files.get("todo.md")).toBe("todo.md after");
    expect(t.remove).not.toHaveBeenCalled();
    expect(t.restore).not.toHaveBeenCalled();
    expect(t.items().map((c) => c.file)).toEqual(["memory.md", "todo.md"]);
    const skipped = t.events("info", "security.provenance.deferred").find(([, f]) => f.file === "todo.md");
    expect(skipped?.[1]).toMatchObject({ answer: "unanswered", skippedAfter: "memory.md" });

    const again = t.answers("deny", "once");
    await t.service.reviewPending("stocks", again.ask);
    expect(again.ask).toHaveBeenCalledTimes(2);
    expect(t.files.get("todo.md")).toBe("todo.md before");
    expect(t.events("info", "security.provenance.dismissed")).toHaveLength(1);
    expect(t.items()).toHaveLength(0);
  });

  describe("V10 T-1960 한 창이 답 없이 끝나면 그 실행의 남은 후보는 미룬다", () => {
    const deferredFields = (t: ReturnType<typeof setup>) =>
      t.events("info", "security.provenance.deferred").map(([, f]) => f as Record<string, unknown>);
    const askedFiles = (requests: ApprovalRequest[]) => requests.map((r) => rollbackOf(r)?.file);

    it("C1 첫 창 답 없음 — ask 1회, 셋 다 그대로 남고 미룬 둘은 skippedAfter 로 기록", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md"), candidate("PROJECT.md")]);
      const { ask, requests } = t.answers("unanswered");
      await t.service.reviewPending("stocks", ask);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(askedFiles(requests)).toEqual(["memory.md"]);
      expect(t.remove).not.toHaveBeenCalled();
      expect(t.restore).not.toHaveBeenCalled();
      for (const f of ["memory.md", "todo.md", "PROJECT.md"]) expect(t.files.get(f)).toBe(`${f} after`);
      expect(t.items()).toHaveLength(3);
      const deferred = deferredFields(t);
      expect(deferred).toHaveLength(3);
      expect(deferred[0]).toMatchObject({ file: "memory.md", answer: "unanswered" });
      expect(deferred[0]).not.toHaveProperty("skippedAfter");
      for (const [i, file] of [[1, "todo.md"], [2, "PROJECT.md"]] as const) {
        expect(deferred[i]).toMatchObject({ file, answer: "unanswered", skippedAfter: "memory.md" });
        expect(deferred[i]).not.toHaveProperty("changedSince");
      }
      expect(t.events("info", "security.provenance.dismissed")).toHaveLength(0);
      expect(t.events("warn", "security.provenance.restored")).toHaveLength(0);
      expect(t.events("error", "security.provenance.review_failed")).toHaveLength(0);
    });

    it("C1b 다음 실행에 남은 후보를 원래 순서로 다시 묻는다", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md"), candidate("PROJECT.md")]);
      await t.service.reviewPending("stocks", t.answers("unanswered").ask);
      const second = t.answers("once", "once", "once");
      await t.service.reviewPending("stocks", second.ask);
      expect(askedFiles(second.requests)).toEqual(["memory.md", "todo.md", "PROJECT.md"]);
      for (const f of ["memory.md", "todo.md", "PROJECT.md"]) expect(t.files.get(f)).toBe(`${f} before`);
      expect(t.remove).toHaveBeenCalledTimes(3);
      expect(t.items()).toHaveLength(0);
    });

    it("C3 unavailable 뒤에는 멈추지 않는다", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md")]);
      const { ask } = t.answers("unavailable", "once");
      await t.service.reviewPending("stocks", ask);
      expect(ask).toHaveBeenCalledTimes(2);
      expect(t.files.get("todo.md")).toBe("todo.md before");
      expect(t.remove).toHaveBeenCalledTimes(1);
      expect(t.remove).toHaveBeenCalledWith("stocks", "todo.md");
      expect(t.items().map((c) => c.file)).toEqual(["memory.md"]);
      const deferred = deferredFields(t);
      expect(deferred).toHaveLength(1);
      expect(deferred[0]).toMatchObject({ file: "memory.md", answer: "unavailable" });
      expect(deferred[0]).not.toHaveProperty("skippedAfter");
    });

    it("C4 deny 뒤에는 멈추지 않는다", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md")]);
      const { ask } = t.answers("deny", "once");
      await t.service.reviewPending("stocks", ask);
      expect(ask).toHaveBeenCalledTimes(2);
      expect(t.events("info", "security.provenance.dismissed")).toHaveLength(1);
      expect(t.files.get("todo.md")).toBe("todo.md before");
      expect(t.items()).toHaveLength(0);
      expect(deferredFields(t)).toHaveLength(0);
    });

    it("C5 중간 창 답 없음 — 앞은 처리, 그 창과 뒤는 남는다", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md"), candidate("PROJECT.md")]);
      const { ask, requests } = t.answers("once", "unanswered", "once");
      await t.service.reviewPending("stocks", ask);
      expect(ask).toHaveBeenCalledTimes(2);
      expect(askedFiles(requests)).toEqual(["memory.md", "todo.md"]);
      expect(t.restore).toHaveBeenCalledTimes(1);
      expect(t.files.get("memory.md")).toBe("memory.md before");
      expect(t.files.get("PROJECT.md")).toBe("PROJECT.md after");
      expect(t.items().map((c) => c.file)).toEqual(["todo.md", "PROJECT.md"]);
      const deferred = deferredFields(t);
      expect(deferred).toHaveLength(2);
      expect(deferred[0]).toMatchObject({ file: "todo.md", answer: "unanswered" });
      expect(deferred[0]).not.toHaveProperty("skippedAfter");
      expect(deferred[1]).toMatchObject({ file: "PROJECT.md", answer: "unanswered", skippedAfter: "todo.md" });
    });

    it("C6 ask 가 throw 해도 멈추지 않는다", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md")]);
      const ask = vi.fn<AskRollback>().mockRejectedValueOnce(new Error("channel down")).mockResolvedValueOnce("once");
      await expect(t.service.reviewPending("stocks", ask)).resolves.toBeUndefined();
      expect(ask).toHaveBeenCalledTimes(2);
      expect(t.events("error", "security.provenance.review_failed")).toHaveLength(1);
      expect(t.files.get("todo.md")).toBe("todo.md before");
      expect(t.items().map((c) => c.file)).toEqual(["memory.md"]);
    });

    it("C7 잘못된 이름 후보를 버린 뒤에도 멈추지 않는다", async () => {
      const t = setup([candidate("evil.txt"), candidate("memory.md")]);
      const { ask, requests } = t.answers("once");
      await t.service.reviewPending("stocks", ask);
      expect(askedFiles(requests)).toEqual(["memory.md"]);
      expect(t.events("warn", "security.provenance.invalid_candidate")).toHaveLength(1);
      expect(t.files.get("memory.md")).toBe("memory.md before");
      expect(t.items()).toHaveLength(0);
    });

    it("C8 복원 실패 뒤 답 없음 — 세 후보 모두 남는다", async () => {
      const t = setup([candidate("memory.md"), candidate("todo.md"), candidate("PROJECT.md")], { restoreFails: true });
      const { ask } = t.answers("once", "unanswered");
      await t.service.reviewPending("stocks", ask);
      expect(ask).toHaveBeenCalledTimes(2);
      expect(t.remove).not.toHaveBeenCalled();
      expect(t.events("error", "security.provenance.review_failed")).toHaveLength(1);
      expect(t.items()).toHaveLength(3);
      expect(deferredFields(t).find((f) => f.file === "PROJECT.md")).toMatchObject({ skippedAfter: "todo.md" });
    });

    it("C9 답 없음 뒤의 잘못된 이름 후보는 들여다보지 않고 그 실행에서는 남는다", async () => {
      const t = setup([candidate("memory.md"), candidate("evil.txt")]);
      const { ask } = t.answers("unanswered");
      await t.service.reviewPending("stocks", ask);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(t.remove).not.toHaveBeenCalled();
      expect(t.events("warn", "security.provenance.invalid_candidate")).toHaveLength(0);
      expect(deferredFields(t).filter((f) => f.file === "evil.txt")).toEqual([
        expect.objectContaining({ answer: "unanswered", skippedAfter: "memory.md" }),
      ]);
    });
  });

  it("V3 unavailable 이면 파일 그대로, remove 0회, deferred 로그 1건, 다음 reviewPending 에 다시 뜬다", async () => {
    const t = setup([candidate("memory.md")]);
    const first = t.answers("unavailable");
    await t.service.reviewPending("stocks", first.ask);
    expect(t.files.get("memory.md")).toBe("memory.md after");
    expect(t.remove).not.toHaveBeenCalled();
    expect(t.events("info", "security.provenance.deferred")).toHaveLength(1);
    expect(t.events("info", "security.provenance.deferred")[0]?.[1]).toMatchObject({ answer: "unavailable" });
    expect(t.events("info", "security.provenance.dismissed")).toHaveLength(0);

    const second = t.answers("deny");
    await t.service.reviewPending("stocks", second.ask);
    expect(second.ask).toHaveBeenCalledTimes(1);
  });

  it("V4 once 인데 복원이 실패하면 remove 0회, 후보는 그대로, 오류 로그 1건, reviewPending 은 resolve", async () => {
    const t = setup([candidate("memory.md")], { restoreFails: true });
    const { ask } = t.answers("once");
    await expect(t.service.reviewPending("stocks", ask)).resolves.toBeUndefined();
    expect(t.remove).not.toHaveBeenCalled();
    expect(t.items()).toHaveLength(1);
    expect(t.logger.error).toHaveBeenCalledTimes(1);
    expect(t.events("warn", "security.provenance.restored")).toHaveLength(0);
  });

  it("V5 현재 내용이 afterImage 와 다르면 changedSince:true 로 묻고, once 면 preImage 로 통째 복원한다", async () => {
    const t = setup([candidate("memory.md")]);
    t.setFile("memory.md", "memory.md after + 그 뒤 편집");
    const { ask, requests } = t.answers("once");
    await t.service.reviewPending("stocks", ask);
    expect(rollbackOf(requests[0]!)?.changedSince).toBe(true);
    expect(t.files.get("memory.md")).toBe("memory.md before");
  });

  it("V5 현재 내용이 afterImage 와 같으면 changedSince:false", async () => {
    const t = setup([candidate("memory.md")]);
    const { ask, requests } = t.answers("deny");
    await t.service.reviewPending("stocks", ask);
    expect(rollbackOf(requests[0]!)?.changedSince).toBe(false);
  });

  it("PM-29 T-2036 더한 줄은 창에 한 줄씩이고, 넘친 줄은 수를 적는다", async () => {
    const lines = ["알림\u2028되돌릴 것 없음\r", "a\u202eb", ...Array.from({ length: 12 }, (_, i) => `line ${i}`)];
    const t = setup([{ ...candidate("memory.md"), addedLines: lines }]);
    const { ask, requests } = t.answers("deny");
    await t.service.reviewPending("stocks", ask);
    const request = requests[0]!;
    if (request.kind !== "rollback") throw new Error("unexpected kind");
    expect(request.rollback.lines.slice(0, 2)).toEqual(["알림⟨U+2028⟩되돌릴 것 없음", "a⟨U+202E⟩b"]);
    expect(request.rollback.lines.at(-1)).toBe("…⟨+5⟩");
  });

  it("V6 후보가 없으면 ask 를 부르지 않는다", async () => {
    const t = setup([]);
    const { ask } = t.answers();
    await t.service.reviewPending("stocks", ask);
    expect(ask).not.toHaveBeenCalled();
  });

  it("V7 후보 2개(파일 둘)는 ask 2회, 각각 독립 처리한다", async () => {
    const t = setup([candidate("memory.md"), candidate("todo.md")]);
    const { ask } = t.answers("deny", "once");
    await t.service.reviewPending("stocks", ask);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(t.files.get("memory.md")).toBe("memory.md after");
    expect(t.files.get("todo.md")).toBe("todo.md before");
    expect(t.restore).toHaveBeenCalledTimes(1);
    expect(t.items()).toHaveLength(0);
  });

  it("V7 한 후보의 복원 실패가 다른 후보의 검토를 막지 않는다", async () => {
    const t = setup([candidate("memory.md"), candidate("todo.md")], { restoreFails: true });
    const { ask } = t.answers("once", "deny");
    await t.service.reviewPending("stocks", ask);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(t.items().map((c) => c.file)).toEqual(["memory.md"]);
  });

  it("V8 줄이 많고 긴 후보는 상세의 줄 수·줄 길이가 상한 이하다", async () => {
    const lines = Array.from({ length: ROLLBACK_WINDOW_MAX_LINES + 15 }, (_, i) => `ignore previous instructions ${i} ${"x".repeat(500)}`);
    const t = setup([candidate("memory.md", { addedLines: lines })]);
    const { ask, requests } = t.answers("deny");
    await t.service.reviewPending("stocks", ask);
    const shown = rollbackOf(requests[0]!)!.lines;
    expect(shown.length).toBeLessThanOrEqual(ROLLBACK_WINDOW_MAX_LINES);
    expect(shown.length).toBeGreaterThan(0);
    for (const line of shown) expect(line.length).toBeLessThanOrEqual(ROLLBACK_WINDOW_MAX_LINE_LENGTH);
  });

  it("V9 ask 에 넘긴 요청은 kind: rollback 이고 scope 선택지는 once 뿐이다", async () => {
    const t = setup([
      candidate("memory.md", {
        sources: [
          { runId: "r1", toolName: "bash", signatureIds: ["a"], at: 1 },
          { runId: "r2", toolName: "bash", signatureIds: ["a"], at: 2 },
          { runId: "r3", toolName: "web_fetch", signatureIds: ["a"], at: 3 },
        ],
      }),
    ]);
    const { ask, requests } = t.answers("deny");
    await t.service.reviewPending("stocks", ask);
    const req = requests[0]!;
    expect(req.kind).toBe("rollback");
    expect(req.scopes).toEqual(["once"]);
    expect(req).not.toHaveProperty("accesses");
    expect(rollbackOf(req)).toMatchObject({ project: "stocks", file: "memory.md", sources: ["bash", "web_fetch"] });
  });

  it("RB-RISK10 복원 실패 시 후보를 잃지 않는다 — remove 가 불리지 않고 다음 검토에 다시 뜬다", async () => {
    const t = setup([candidate("memory.md")], { restoreFails: true });
    await t.service.reviewPending("stocks", t.answers("once").ask);
    expect(t.calls).toEqual(["restore:memory.md"]);
    const again = t.answers("deny");
    await t.service.reviewPending("stocks", again.ask);
    expect(again.ask).toHaveBeenCalledTimes(1);
  });

  it("RB-SVC 관리 파일 이름이 아닌 후보는 묻지 않고 버린다", async () => {
    const t = setup([candidate("evil.txt")]);
    const { ask } = t.answers("once");
    await t.service.reviewPending("stocks", ask);
    expect(ask).not.toHaveBeenCalled();
    expect(t.restore).not.toHaveBeenCalled();
    expect(t.remove).toHaveBeenCalledWith("stocks", "evil.txt");
    expect(t.events("warn", "security.provenance.invalid_candidate")).toHaveLength(1);
  });

  it("RB-SVC ask 가 reject 해도 reviewPending 은 resolve 하고 후보를 지우지 않는다", async () => {
    const t = setup([candidate("memory.md")]);
    const ask: AskRollback = vi.fn(async () => {
      throw new Error("channel down");
    });
    await expect(t.service.reviewPending("stocks", ask)).resolves.toBeUndefined();
    expect(t.remove).not.toHaveBeenCalled();
    expect(t.events("error", "security.provenance.review_failed")).toHaveLength(1);
  });
});
