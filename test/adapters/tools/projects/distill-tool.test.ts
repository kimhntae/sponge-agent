/**
 * project_distill 도구 — run 20260930_distill-tool-cleanup-request §5 (PD-01~PD-12, PD-14, PD-95).
 * 결과 문장 계약: "Tidying done"는 advanced·nothing에서만 나온다.
 */
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { describe, it, expect, vi } from "vitest";
import {
  createProjectDistillTool,
  PROJECT_DISTILL_TOOL_NAME,
} from "../../../../src/adapters/tools/projects/distill-tool.js";
import type {
  DistillOutcome,
  DistillStatus,
  ProjectDistillPort,
} from "../../../../src/contracts/projects/distill.js";

const signal = () => new AbortController().signal;

function makeTool(outcome: DistillOutcome | Error, sessionKey = "project:stocks:cli:main") {
  const distill = vi.fn(async (_id: string, _opts?: { signal?: AbortSignal }): Promise<DistillOutcome> => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  const port: ProjectDistillPort = { distill };
  const tool = new CompositeToolRegistry([createProjectDistillTool({ port, getSessionKey: () => sessionKey })]);
  return { tool, distill };
}

const run = async (tool: CompositeToolRegistry, input: unknown = {}, sig = signal()) =>
  String(await tool.executeTool(PROJECT_DISTILL_TOOL_NAME, input, sig));

/** A failed call rejects (T-1255); its message is the sentence the model reads. */
const runFail = async (tool: CompositeToolRegistry, input: unknown = {}, sig = signal()) => {
  const err: unknown = await tool.executeTool(PROJECT_DISTILL_TOOL_NAME, input, sig).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error("expected the call to reject");
  return err.message;
};

describe("project_distill — 결과 문장 계약 (D3)", () => {
  it("PD-01 advanced: 정리 완료 + 정리한 날짜 (재작성은 구간 수를 말하지 않는다)", async () => {
    const { tool } = makeTool({ status: "advanced", distilledFrom: "2026-09-01", distilledUntil: "2026-09-28" });
    const text = await run(tool);
    expect(text).toContain("Tidying done");
    expect(text).toContain("2026-09-28");
    expect(text).not.toContain("chunk");
  });

  it("PD-01b advanced: 직전 워터마크('N 이후')가 아니라 실제로 읽은 로그 범위·개수를 말한다", async () => {
    const { tool } = makeTool({
      status: "advanced", distilledFrom: "2026-08-02", distilledUntil: "2026-10-01",
      firstLogDate: "2026-09-29", logFiles: 2,
    });
    const text = await run(tool);
    expect(text).toContain("2026-09-29~2026-10-01: distilled 2 daily log(s) from that range");
    expect(text).not.toContain("2026-08-02");
    expect(text).not.toContain("after ");
  });

  it("PD-01c 하루치만 읽었으면 범위가 아니라 그 날짜 하나", async () => {
    const { tool } = makeTool({
      status: "advanced", distilledUntil: "2026-10-01", firstLogDate: "2026-10-01", logFiles: 1,
    });
    const text = await run(tool);
    expect(text).toContain("2026-10-01: distilled 1 daily log(s) from that range");
    expect(text).not.toContain("~");
  });

  it("PD-02 nothing: 정리 완료 + 증류할 로그 없음, 날짜 전진을 주장하지 않는다", async () => {
    const { tool } = makeTool({ status: "nothing", distilledUntil: "2026-09-28" });
    const text = await run(tool);
    expect(text).toContain("Tidying done");
    expect(text).toContain("there are no new daily logs to distill");
    expect(text).not.toContain("advanced");
  });

  it("PD-03 failed: 완료라고 말하지 않고 실패 사유와 보존된 날짜를 밝힌다", async () => {
    const { tool } = makeTool({ status: "failed", distilledUntil: "2026-09-14", reason: "검증 실패: 섹션 누락" });
    const text = await runFail(tool);
    expect(text).not.toContain("Tidying done");
    expect(text).toContain("검증 실패: 섹션 누락");
    expect(text).toContain("2026-09-14");
    expect(text).toContain("The range already finished is kept");
  });

  it("PD-05 no_project", async () => {
    const text = await runFail(makeTool({ status: "no_project" }).tool);
    expect(text).not.toContain("Tidying done");
    expect(text).toContain("no project matches this session");
  });

  it("PD-06 unavailable", async () => {
    const text = await runFail(makeTool({ status: "unavailable" }).tool);
    expect(text).not.toContain("Tidying done");
    expect(text).toContain("the distillation service is not connected");
  });

  it("PD-07 불변식: '정리 완료'는 advanced·nothing 두 상태뿐", async () => {
    const outcomes: Record<DistillStatus, DistillOutcome> = {
      advanced: { status: "advanced", distilledUntil: "2026-09-28" },
      nothing: { status: "nothing" },
      failed: { status: "failed", reason: "x" },
      no_project: { status: "no_project" },
      unavailable: { status: "unavailable" },
    };
    const complete: string[] = [];
    for (const [status, outcome] of Object.entries(outcomes)) {
      const text = await run(makeTool(outcome).tool).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (text.includes("Tidying done")) complete.push(status);
    }
    expect(complete.sort()).toEqual(["advanced", "nothing"]);
  });

  it("PD-08 advanced인데 날짜가 없으면 완료 문구를 만들지 않는다", async () => {
    const text = await runFail(makeTool({ status: "advanced" }).tool);
    expect(text).not.toContain("Tidying done");
    expect(text).toContain("has no distilled-until date");
  });

  it("PD-09 포트 예외는 도구 밖으로 새지 않고 실패 문장이 된다", async () => {
    const text = await runFail(makeTool(new Error("boom")).tool);
    expect(text).not.toContain("Tidying done");
    expect(text).toContain("boom");
  });

  it("PD-10 설명에 날짜 없으면 끝났다고 말하지 말라는 규칙이 있다", async () => {
    const [def] = await makeTool({ status: "nothing" }).tool.listTools();
    expect(def!.name).toBe("project_distill");
    expect(def!.description).toContain("the cleanup is finished only when the result states a distilled-until date"); // T-125
    expect(def!.description).toContain("distilledUntil");
  });
});

describe("project_distill — 프로젝트는 세션 키에서 도출 (D1)", () => {
  it("PD-11 세션 키의 프로젝트로 정확히 1회 호출한다", async () => {
    const { tool, distill } = makeTool({ status: "nothing" }, "project:stocks:cli:main");
    await run(tool, {});
    expect(distill).toHaveBeenCalledTimes(1);
    expect(distill.mock.calls[0]![0]).toBe("stocks");
  });

  it("PD-12 입력에 projectId를 주면 거부하고 포트를 부르지 않는다", async () => {
    const { tool, distill } = makeTool({ status: "nothing" }, "project:stocks:cli:main");
    await expect(run(tool, { projectId: "other" })).rejects.toThrow(/invalid input/);
    expect(distill).not.toHaveBeenCalled();
  });

  it("PD-14 프로젝트 키가 아닌 세션이면 포트를 부르지 않고 no_project 문장", async () => {
    const { tool, distill } = makeTool({ status: "nothing" }, "compaction");
    const text = await runFail(tool);
    expect(distill).not.toHaveBeenCalled();
    expect(text).not.toContain("Tidying done");
    expect(text).toContain("no project matches this session");
  });

  it("PD-95 도구가 받은 중단 신호를 포트에 그대로 전달한다", async () => {
    const { tool, distill } = makeTool({ status: "nothing" });
    const sig = signal();
    await run(tool, {}, sig);
    expect(distill.mock.calls[0]![1]?.signal).toBe(sig);
  });
});

describe("project_distill — memory.md 변경 요약 (재작성)", () => {
  const advanced = (memoryChange: NonNullable<DistillOutcome["memoryChange"]>): DistillOutcome => ({
    status: "advanced",
    distilledUntil: "2026-10-01",
    firstLogDate: "2026-09-29",
    logFiles: 2,
    memoryChange,
  });

  it("f1 변경 개수와 요약 파일 경로를 정리 완료 문구에 덧붙인다", async () => {
    const text = await run(
      makeTool(advanced({ added: 3, removed: 2, summaryPath: "/p/memory/distill/2026-10-18-090507.md" })).tool,
    );
    expect(text).toContain("Tidying done");
    expect(text).toContain("memory.md changes: +3 −2");
    expect(text).toContain("/p/memory/distill/2026-10-18-090507.md");
  });

  it("f2·f3 마이그레이션이면 그 사실을 밝히고, 아니면 언급하지 않는다", async () => {
    const migrated = await run(makeTool(advanced({ added: 5, removed: 9, migration: true })).tool);
    expect(migrated).toContain("for the first time");
    const plain = await run(makeTool(advanced({ added: 1, removed: 0 })).tool);
    expect(plain).not.toContain("reclassified");
  });

  it("f4 삭제 항목은 최대 5개만 미리보고 나머지는 개수로 말한다", async () => {
    const removedPreview = Array.from({ length: 7 }, (_, i) => `- 삭제항목${String(i + 1)}`);
    const text = await run(makeTool(advanced({ added: 0, removed: 7, removedPreview })).tool);
    expect(text).toContain("삭제항목5");
    expect(text).not.toContain("삭제항목6");
    expect(text).toContain("and 2 more");
  });

  it("f5 삭제가 없으면 삭제 목록 문구가 없다", async () => {
    const text = await run(makeTool(advanced({ added: 2, removed: 0 })).tool);
    expect(text).not.toContain("Removed items");
  });

  it("f6 변경 정보가 없는 옛 형태 advanced는 그대로 통과한다", async () => {
    const text = await run(makeTool({ status: "advanced", distilledUntil: "2026-10-01" }).tool);
    expect(text).toContain("Tidying done");
    expect(text).not.toContain("memory.md changes");
  });

  it("f8·f9 failed·nothing은 변경 요약을 주장하지 않는다", async () => {
    const failed = await runFail(
      makeTool({ status: "failed", reason: "x", memoryChange: { added: 1, removed: 1 } }).tool,
    );
    expect(failed).not.toContain("Tidying done:");
    expect(failed).not.toContain("memory.md changes");
    const nothing = await run(makeTool({ status: "nothing", distilledUntil: "2026-09-28" }).tool);
    expect(nothing).toContain("Tidying done");
    expect(nothing).not.toContain("memory.md changes");
  });

  it("f10·f11 삭제 항목의 개행은 한 줄로 접고 긴 줄은 잘라 도구 결과 형식을 지킨다", async () => {
    const removedPreview = [`- 첫째\n둘째\n\n  셋째`, `- ${"가".repeat(300)}`];
    const text = await run(makeTool(advanced({ added: 0, removed: 2, removedPreview })).tool);
    expect(text).toContain("- 첫째 둘째 셋째");
    expect(text).not.toContain("가".repeat(100));
    expect(text).toContain("…");
    expect(text.split("\n").length).toBe(1);
  });
});
