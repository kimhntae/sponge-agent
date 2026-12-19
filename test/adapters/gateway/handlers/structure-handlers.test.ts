/**
 * `structure.*` RPC (명세 WM-04·PM-02, run 20261014_project-structure-review §5 N2~N7).
 *
 * 프로젝트는 세션 키에서만 풀고, 소유자의 CLI 세션 키만 받는다. 잘못 읽힌 번호 목록은 서비스에 닿기 전에 거부된다.
 */
import { describe, expect, it, vi } from "vitest";
import { buildStructureHandlers } from "../../../../src/adapters/gateway/handlers/structure-handlers.js";
import { parseTelegramTarget, chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { OwnerCommandService, type OwnerCommandProjects } from "../../../../src/app/commands/owner-command-service.js";
import type { StructureReviewAdmin } from "../../../../src/contracts/projects/structure-review.js";
import { buildCronSessionKey } from "../../../../src/app/cron/session-key.js";
import { noopRemoval } from "../../../helpers/project-removal.js";

function makeAdmin() {
  const calls: Array<[string, ...unknown[]]> = [];
  const admin: StructureReviewAdmin = {
    show: (projectId) => (calls.push(["show", projectId]), `shown:${projectId}`),
    apply: (projectId, numbers) => (calls.push(["apply", projectId, numbers]), `applied:${projectId}`),
    reject: (projectId) => (calls.push(["reject", projectId]), `rejected:${projectId}`),
    undo: (projectId) => (calls.push(["undo", projectId]), `undone:${projectId}`),
    rename: (projectId, number, to) => (calls.push(["rename", projectId, number, to]), `renamed:${projectId}`),
    usage: () => "usage",
  };
  return { admin, calls };
}
const PROJECTS = ["alpha", "beta"];
/** 서버가 기록한 채널 — Telegram 대화의 키는 telegram, 나머지는 CLI 가 붙은(attach) 세션이다 (D3). */
function build(admin: StructureReviewAdmin) {
  return buildStructureHandlers({
    ownerCommands: new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      structure: admin,
      projects: { listProjectNames: () => ({ ok: true, value: [...PROJECTS] }) } as unknown as OwnerCommandProjects,
      getSessionChannelType: (key) => (parseTelegramTarget(key) !== undefined ? "telegram" : "cli"),
    }),
  });
}
const CLI_A = "project:alpha:cli:main";

describe("structure-handlers", () => {
  it("네 메서드가 세션 키의 프로젝트로 서비스를 부르고 문장을 돌려준다", async () => {
    const { admin, calls } = makeAdmin();
    const handlers = build(admin);
    expect(Object.keys(handlers).sort()).toEqual(["structure.apply", "structure.reject", "structure.rename", "structure.show", "structure.undo"]);
    await expect(handlers["structure.show"]!({ sessionKey: CLI_A }, {} as never)).resolves.toEqual({ text: "shown:alpha" });
    await expect(handlers["structure.apply"]!({ sessionKey: CLI_A }, {} as never)).resolves.toEqual({ text: "applied:alpha" });
    await expect(handlers["structure.apply"]!({ sessionKey: CLI_A, numbers: [1, 3] }, {} as never)).resolves.toEqual({ text: "applied:alpha" });
    await expect(handlers["structure.reject"]!({ sessionKey: CLI_A }, {} as never)).resolves.toEqual({ text: "rejected:alpha" });
    await expect(handlers["structure.undo"]!({ sessionKey: CLI_A }, {} as never)).resolves.toEqual({ text: "undone:alpha" });
    expect(calls).toEqual([
      ["show", "alpha"],
      ["apply", "alpha", undefined],
      ["apply", "alpha", [1, 3]],
      ["reject", "alpha"],
      ["undo", "alpha"],
    ]);
  });

  it("N2 A의 세션 키에 projectId: B 를 얹어도 B 는 건드려지지 않는다 — 프로젝트는 키에서만 푼다", async () => {
    const { admin, calls } = makeAdmin();
    const handlers = build(admin);
    for (const method of ["structure.show", "structure.apply", "structure.reject", "structure.undo"]) {
      await handlers[method]!({ sessionKey: CLI_A, projectId: "beta", project: "beta" }, {} as never);
    }
    expect(calls.every((call) => call[1] === "alpha")).toBe(true);
  });

  it.each([
    [undefined],
    [{}],
    [{ sessionKey: "" }],
    [{ sessionKey: "   " }],
    [{ sessionKey: "not-a-key" }],
    [{ sessionKey: "acp:x" }],
    [{ sessionKey: "project:nosuch:cli:main" }],
  ])("N3 세션 키가 없거나 해석할 수 없으면 오류이고 서비스를 부르지 않는다 — %j", async (params) => {
    const { admin, calls } = makeAdmin();
    const handlers = build(admin);
    for (const method of Object.keys(handlers)) {
      await expect(handlers[method]!(params, {} as never)).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    }
    expect(calls).toEqual([]);
  });

  it.each([[[1.5]], [[0]], [[31]], [[1, 1]], [["1"]], [[]], ["1,3"], [null]])(
    "N4 apply 의 번호가 %j 이면 오류이고 서비스를 부르지 않는다",
    async (numbers) => {
      const { admin, calls } = makeAdmin();
      await expect(build(admin)["structure.apply"]!({ sessionKey: CLI_A, numbers }, {} as never)).rejects.toMatchObject({
        gatewayError: { code: "INVALID_REQUEST" },
      });
      expect(calls).toEqual([]);
    },
  );

  it("N6 그 프로젝트의 그룹·Telegram 1:1·예약 실행·하위 에이전트 세션 키로는 거부된다", async () => {
    const { admin, calls } = makeAdmin();
    const handlers = build(admin);
    const keys = [
      chatIdToSessionKey(-1001234, "alpha"),
      chatIdToSessionKey(-1001234, "alpha", 7),
      chatIdToSessionKey(6100, "alpha"),
      buildCronSessionKey("alpha", "nightly"),
      "project:alpha:subagent:child",
    ];
    for (const sessionKey of keys) {
      for (const method of Object.keys(handlers)) {
        await expect(handlers[method]!({ sessionKey, numbers: [1] }, {} as never), `${method} ${sessionKey}`).rejects.toMatchObject({
          gatewayError: { code: "FORBIDDEN" },
        });
      }
    }
    expect(calls).toEqual([]);
  });

  it("PM-02 N7 구조 명령은 승인 요청을 만들지 않는다 — 핸들러는 승인 경로를 받지 않는다", async () => {
    const { admin } = makeAdmin();
    const requestApproval = vi.fn();
    const handlers = build(admin);
    for (const method of Object.keys(handlers)) await handlers[method]!({ sessionKey: CLI_A }, { requestApproval } as never);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(buildStructureHandlers.length).toBe(1);
  });
});

describe("structure-handlers — 판정 입력은 서버 기록 (명령 통합 D3)", () => {
  it("WM-04 소유자가 아닌 호출자는 구조 계획을 적용하지 못한다 — telegram 기록·기록 없음은 FORBIDDEN, 서비스 미호출", async () => {
    const { admin, calls } = makeAdmin();
    for (const channel of ["telegram", undefined] as const) {
      const handlers = buildStructureHandlers({
        ownerCommands: new OwnerCommandService({
          locale: "ko",
          removeProject: noopRemoval,
          structure: admin,
          projects: { listProjectNames: () => ({ ok: true, value: [...PROJECTS] }) } as unknown as OwnerCommandProjects,
          getSessionChannelType: () => channel,
        }),
      });
      await expect(handlers["structure.apply"]!({ sessionKey: CLI_A }, {} as never)).rejects.toMatchObject({
        gatewayError: { code: "FORBIDDEN" },
      });
    }
    expect(calls).toEqual([]);
  });

  it("응답 text 는 서비스(StructureReviewAdmin)가 돌려준 문장 그대로다", async () => {
    const { admin } = makeAdmin();
    await expect(build(admin)["structure.show"]!({ sessionKey: CLI_A }, {} as never)).resolves.toEqual({ text: "shown:alpha" });
  });
});
