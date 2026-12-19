/**
 * `/structure rename <번호> <새 경로>` — 두 채널이 같은 문법·같은 뜻 (T-1424 §5 SN-X1~X3, 명세 WM-04).
 * CLI(RPC)와 Telegram(소유자 명령 파서)이 같은 `parseStructureCommand` 를 쓰고, RPC 가 서비스를 같은 인자로 부른다.
 */
import { describe, expect, it } from "vitest";
import { buildStructureHandlers } from "../../../src/adapters/gateway/handlers/structure-handlers.js";
import { parseTelegramTarget } from "../../../src/adapters/channels/telegram/session-key.js";
import { OwnerCommandService, type OwnerCommandProjects } from "../../../src/app/commands/owner-command-service.js";
import { parseStructureCommand, type StructureReviewAdmin } from "../../../src/contracts/projects/structure-review.js";
import { parseOwnerCommand } from "../../../src/core/commands/owner-command-parse.js";
import { structureRequest } from "../../../src/entrypoints/cli/structure-command.js";
import { noopRemoval } from "../../helpers/project-removal.js";

const KEY = "project:alpha:cli:main";

function admin() {
  const calls: unknown[] = [];
  const structure: StructureReviewAdmin = {
    show: () => "shown",
    apply: () => "applied",
    reject: () => "rejected",
    undo: () => "undone",
    rename: (projectId, number, to) => (calls.push([projectId, number, to]), "renamed"),
    usage: () => "usage",
  };
  return { structure, calls };
}

function handlers(structure: StructureReviewAdmin) {
  return buildStructureHandlers({
    ownerCommands: new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      structure,
      projects: { listProjectNames: () => ({ ok: true, value: ["alpha"] }) } as unknown as OwnerCommandProjects,
      getSessionChannelType: (key) => (parseTelegramTarget(key) !== undefined ? "telegram" : "cli"),
    }),
  });
}

describe("/structure rename", () => {
  it("SN-X1 같은 문자열을 CLI 와 소유자 명령 파서가 같게 읽는다", () => {
    const text = "rename 1 notes-old";
    expect(parseStructureCommand(text)).toEqual({ ok: true, value: { kind: "rename", number: 1, to: "notes-old" } });
    expect(parseOwnerCommand("structure", text)).toEqual({
      ok: true,
      value: { name: "structure", command: { kind: "rename", number: 1, to: "notes-old" } },
    });
    expect(structureRequest(text, KEY)).toEqual({
      method: "structure.rename",
      params: { sessionKey: KEY, number: 1, to: "notes-old" },
    });
    // A path with spaces is taken whole.
    expect(parseStructureCommand("rename 2  내 구조 폴더 ")).toEqual({ ok: true, value: { kind: "rename", number: 2, to: "내 구조 폴더" } });
  });

  it("SN-X2 RPC structure.rename 은 서비스를 같은 인자로 부른다", async () => {
    const { structure, calls } = admin();
    await expect(handlers(structure)["structure.rename"]!({ sessionKey: KEY, number: 1, to: "notes-old" }, {} as never)).resolves.toEqual({
      text: "renamed",
    });
    expect(calls).toEqual([["alpha", 1, "notes-old"]]);
  });

  it.each(["rename", "rename 1", "rename x notes", "rename 0 notes", "rename 31 notes", "rename 1 ../up", "rename 1 /abs"])(
    "SN-X3 인자가 틀린 %j 는 두 파서 모두 거부한다",
    (text) => {
      expect(parseStructureCommand(text).ok).toBe(false);
      expect(parseOwnerCommand("structure", text).ok).toBe(false);
      expect(structureRequest(text, KEY)).toEqual({ method: undefined });
    },
  );

  it("SN-X3 RPC 로 틀린 인자가 오면 같은 접근 규칙을 거친 뒤 서비스가 자기 문장으로 답한다", async () => {
    const { structure, calls } = admin();
    await expect(handlers(structure)["structure.rename"]!({ sessionKey: KEY, number: "x" }, {} as never)).resolves.toEqual({
      text: "renamed",
    });
    expect(calls).toEqual([["alpha", 0, ""]]);
    await expect(
      handlers(structure)["structure.rename"]!({ sessionKey: "project:alpha:subagent:child", number: 1, to: "x" }, {} as never),
    ).rejects.toMatchObject({ gatewayError: { code: "FORBIDDEN" } });
  });
});
