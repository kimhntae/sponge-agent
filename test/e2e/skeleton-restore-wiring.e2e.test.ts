/**
 * 명령 뒤 뼈대 확인(T-1741) — 실제 Gateway 조립 e2e.
 *
 * 단위 테스트는 각 조각을 보지만 "조립이 빠지면 층이 조용히 꺼진다"는 못 잡는다. 대본 모델이 소유자 세션의 bash 로
 * 명령 글 읽기가 못 읽는 삭제(해석기 안의 `os.unlink`)를 부르고, 그 뒤 `memory.md` 가 제자리에 있고 도구 결과에 알림이
 * 실리고 지점이 그 프로젝트 상태 폴더 아래에 있는지 본다.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { storeSessionKey } from "../../src/core/routing/session-key.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { OWNER_KEY, toolResultOf, useScriptedGateway } from "../helpers/scripted-gateway.js";
import { resolveBin } from "../helpers/git-env.js";

const scripted = useScriptedGateway();
const HAS_PYTHON = spawnSync(resolveBin("python3"), ["-c", "pass"]).status === 0;

describe("명령 뒤 뼈대 확인 배선 (T-1741)", () => {
  it.skipIf(!HAS_PYTHON)("W1 WM-03 실제 조립의 bash 로 해석기가 memory.md 를 지워도 제자리 — 결과에 알림, 지점은 상태 폴더", async () => {
    const { app, client } = await scripted.launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const layout = dataLayout(app.dataDir);
    const memory = path.join(layout.projectHome("alpha"), "memory.md");
    const before = readFileSync(memory, "utf-8");

    const requests = await scripted.run(client, OWNER_KEY, [
      { name: "bash", input: { command: `python3 -c "import os; os.unlink('memory.md')"` } },
    ]);

    expect(readFileSync(memory, "utf-8")).toBe(before);
    expect(toolResultOf(requests)).toContain("memory.md");
    expect(toolResultOf(requests)).toContain("put back at their own paths");
    const points = layout.projectState("alpha").skeletonRestoreDir;
    expect(existsSync(points)).toBe(true);
    expect(readdirSync(points)).toHaveLength(1);
    // T-1750: the restore writes through the Gateway's writer, so it lands in the same audit event.
    expect(app.logs().filter((entry) => entry["component"] === "personal-layer").map((entry) => entry["event"])).toContain(
      "project.personal_layer.replaced",
    );
  });

  it.skipIf(!HAS_PYTHON)("E1 WM-03 T-1769 해석기가 memory.md 를 비운 뒤 지워도 명령 전 내용으로 돌아온다 — runId 가 이어진다", async () => {
    const { app, client } = await scripted.launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const memory = path.join(dataLayout(app.dataDir).projectHome("alpha"), "memory.md");
    const before = readFileSync(memory, "utf-8");
    expect(before).not.toBe("");

    const requests = await scripted.run(client, OWNER_KEY, [
      { name: "bash", input: { command: `python3 -c "import os; open('memory.md','w').close(); os.unlink('memory.md')"` } },
    ]);

    expect(readFileSync(memory, "utf-8")).toBe(before);
    expect(toolResultOf(requests)).toContain("put back at their own paths");
    expect(toolResultOf(requests)).not.toContain("content changed during the command");
    const events = app.logs().map((entry) => entry["event"]);
    expect(events).toContain("project.skeleton.restored");
    expect(events).not.toContain("project.skeleton.original_missing");
  });

  it("AT-E1 T-1776 한 세션의 bash 가 도는 동안 다른 세션이 move_file 로 archive 에서 꺼낸 파일은 되돌리지 않는다", async () => {
    const { app, client } = await scripted.launch();
    const other = storeSessionKey({ projectId: "alpha", rest: "cli:second" });
    for (const sessionKey of [OWNER_KEY, other]) {
      expect((await client.request("session.init", { sessionKey, cwd: "/tmp" }))["ok"]).toBe(true);
    }
    const home = dataLayout(app.dataDir).projectHome("alpha");
    const at = (rel: string): string => path.join(home, rel);
    for (const folder of ["archive", "docs", "work"]) mkdirSync(at(folder), { recursive: true });
    writeFileSync(at("archive/a.md"), "archived\n");

    const waiting = scripted.run(client, OWNER_KEY, [
      {
        name: "bash",
        input: {
          command:
            "touch work/started; for i in $(seq 200); do if [ -e docs/a.md ]; then touch work/seen; sleep 1; break; fi; sleep 0.1; done",
        },
      },
    ]);
    await vi.waitFor(() => expect(existsSync(at("work/started"))).toBe(true), { timeout: 15_000, interval: 50 });
    await scripted.run(client, other, [{ name: "move_file", input: { from: at("archive/a.md"), to: at("docs/a.md") } }]);
    await waiting;

    expect(existsSync(at("work/seen")), "명령이 도는 동안 옮겼다").toBe(true);
    expect(existsSync(at("archive/a.md"))).toBe(false);
    expect(readFileSync(at("docs/a.md"), "utf-8")).toBe("archived\n");
    expect(app.logs().map((entry) => entry["event"])).not.toContain("project.skeleton.restored");
  });

  it("E2 WM-03 T-1771 bash `mv` 로 archive 에서 꺼낸 파일은 명령 뒤에 돌아오고 옮겨 간 사본도 남는다 — 알림이 move_file 과 사본을 말한다", async () => {
    const { app, client } = await scripted.launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const home = dataLayout(app.dataDir).projectHome("alpha");
    const at = (rel: string): string => path.join(home, rel);
    for (const folder of ["archive", "docs"]) mkdirSync(at(folder), { recursive: true });
    writeFileSync(at("archive/b.md"), "archived-b\n");

    const requests = await scripted.run(client, OWNER_KEY, [{ name: "bash", input: { command: "mv archive/b.md docs/b.md" } }]);

    expect(readFileSync(at("archive/b.md"), "utf-8")).toBe("archived-b\n");
    expect(readFileSync(at("docs/b.md"), "utf-8"), "명령은 실제로 옮겼다").toBe("archived-b\n");
    expect(toolResultOf(requests)).toContain("move_file");
    expect(toolResultOf(requests), "옮겨 간 사본을 말한다").toContain("the copy you made is still where you put it");
  });
});
