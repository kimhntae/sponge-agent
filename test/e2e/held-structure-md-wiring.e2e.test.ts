/**
 * 1판 프로젝트의 사용자 `STRUCTURE.md` — 실제 Gateway 조립 e2e (T-1432, run 20261121_t1432-held-structure-md §5 W-H1~3).
 *
 * `STRUCTURE.md` 는 2판에 생긴 뼈대 이름이다. 그 전에 만든 프로젝트에 같은 이름의 사용자 폴더·파일이 있으면 held 이고,
 * 컨텍스트 조립은 그것을 읽지 않으며 쓰기 감시는 그 이름만 지키지 않는다. 두 의존은 조립이 넘기는 선택 주입이라
 * 빠지면 조용히 옛 동작이 된다 — 단위 테스트가 못 잡는 그 배선을 여기서 본다. 모델은 `fetch` 대역이 대본대로 답한다.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { type Booted } from "../helpers/gateway-boot.js";
import {
  OWNER_KEY,
  approvalRequests,
  logsOf,
  systemOf,
  useScriptedGateway,
  type ScriptedClient,
} from "../helpers/scripted-gateway.js";
import { structureMdWith } from "../helpers/structure-table.js";

const scripted = useScriptedGateway();
const USER_MARKER = "USER_OWN_STRUCTURE_E2E_메모";

/** A structure table with `n` project-folder rows — over the cap (15) when `n` is larger. */
const rows = (n: number): string =>
  structureMdWith(Array.from({ length: Math.min(n, 15) }, (_, i) => `f${i}`)).replace(
    "\n## Shared folders",
    `${Array.from({ length: Math.max(0, n - 15) }, (_, i) => `| extra${i}/ | | |\n`).join("")}\n## Shared folders`,
  );

type Ctx = { app: Booted; client: ScriptedClient; home: string; structure: string };

async function launch(): Promise<Ctx> {
  const { app, client } = await scripted.launch();
  expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  const home = dataLayout(app.dataDir).projectHome("alpha");
  return { app, client, home, structure: path.join(home, "STRUCTURE.md") };
}

/** Turns `alpha` into a project made at the 1st version — before `STRUCTURE.md` was sponge's. */
function asVersionOne(ctx: Ctx): void {
  const store = new ProjectStore({ dataDir: ctx.app.dataDir });
  expect(store.updateManifest("alpha", (manifest) => ({ ...manifest, templateVersion: 1 })).ok).toBe(true);
}

/** A bash turn that replaces `STRUCTURE.md` with an over-cap table prepared next to it. */
async function writeOverCap(ctx: Ctx): Promise<void> {
  const prepared = path.join(ctx.home, "big-table.md");
  writeFileSync(prepared, rows(16));
  await scripted.run(ctx.client, OWNER_KEY, [{ name: "bash", input: { command: `cp "${prepared}" "${ctx.structure}"` } }]);
}

describe("held 사용자 STRUCTURE.md 배선 (T-1432)", () => {
  it("W-H1 1판 프로젝트의 사용자 STRUCTURE.md/ 폴더 — run 이 끝나고 프롬프트에 구조 블록도 그 안의 글도 없다", async () => {
    const ctx = await launch();
    rmSync(ctx.structure);
    mkdirSync(ctx.structure);
    writeFileSync(path.join(ctx.structure, "notes.md"), USER_MARKER);
    asVersionOne(ctx);

    const requests = await scripted.run(ctx.client, OWNER_KEY);
    expect(requests.length).toBeGreaterThan(0);
    const system = systemOf(requests[0]);
    expect(system).not.toContain("<project_structure>");
    expect(system).not.toContain(USER_MARKER);
  });

  it("W-H2 1판 프로젝트의 사용자 STRUCTURE.md 파일 — 실리지 않고, 상한을 넘겨 써도 되돌리지 않는다", async () => {
    const ctx = await launch();
    writeFileSync(ctx.structure, `# 내 구조 메모\n${USER_MARKER}\n`);
    asVersionOne(ctx);

    const first = await scripted.run(ctx.client, OWNER_KEY);
    expect(systemOf(first[0])).not.toContain(USER_MARKER);

    await writeOverCap(ctx);
    expect(readFileSync(ctx.structure, "utf-8")).toBe(rows(16));
    expect(logsOf(ctx.app, "project.write_guard.reverted")).toEqual([]);
  });

  it("W-H3 held 가 아닌 프로젝트의 STRUCTURE.md 는 같은 쓰기가 되돌려진다 — 감시가 조립에 들어 있다", async () => {
    const ctx = await launch();
    writeFileSync(ctx.structure, rows(14));
    await writeOverCap(ctx);
    expect(readFileSync(ctx.structure, "utf-8")).toBe(rows(14));
    expect(logsOf(ctx.app, "project.write_guard.reverted")).toHaveLength(1);
  });
});

/**
 * T-1431 — the agent's pre-checks (delete guard, workspace rules, injection pre-block) read the held names from the
 * session's path view, which the Gateway fills from the same `SkeletonNames` record. Without the wiring they would
 * silently keep protecting the user's entry as skeleton.
 */
describe("held 사용자 STRUCTURE.md — 에이전트 사전 판정 배선 (T-1431)", () => {
  it("W-H4 PM-02 WM-03 1판 프로젝트의 사용자 STRUCTURE.md 는 delete_file 로 지워진다 — 승인 요청 없음", async () => {
    const ctx = await launch();
    writeFileSync(ctx.structure, `# 내 구조 메모\n${USER_MARKER}\n`);
    asVersionOne(ctx);

    await scripted.run(ctx.client, OWNER_KEY, [{ name: "delete_file", input: { path: ctx.structure } }]);
    expect(existsSync(ctx.structure)).toBe(false);
    expect(approvalRequests(ctx.app, ctx.client)).toEqual([]);
  });

  it("W-H5 WM-03 held 가 아닌 프로젝트의 STRUCTURE.md 는 같은 delete_file 이 거부된다 — 승인 요청 없음", async () => {
    const ctx = await launch();
    const before = readFileSync(ctx.structure, "utf-8");

    await scripted.run(ctx.client, OWNER_KEY, [{ name: "delete_file", input: { path: ctx.structure } }]);
    expect(readFileSync(ctx.structure, "utf-8")).toBe(before);
    expect(logsOf(ctx.app, "delete_guard.denied")).toHaveLength(1);
    expect(approvalRequests(ctx.app, ctx.client)).toEqual([]);
  });

  it("W-H6 1판 프로젝트의 사용자 STRUCTURE.md 에 상한을 넘는 write_file 이 사전 거부 없이 그대로 쓰인다", async () => {
    const ctx = await launch();
    writeFileSync(ctx.structure, `# 내 구조 메모\n${USER_MARKER}\n`);
    asVersionOne(ctx);

    await scripted.run(ctx.client, OWNER_KEY, [{ name: "write_file", input: { path: ctx.structure, content: rows(16) } }]);
    expect(readFileSync(ctx.structure, "utf-8")).toBe(rows(16));
    expect(logsOf(ctx.app, "project.write_guard.reverted")).toEqual([]);
    expect(approvalRequests(ctx.app, ctx.client)).toEqual([]);
  });
});
