/**
 * 가이드 목차와 가이드 읽기 경로의 **배선** — 실제 조립을 띄워, 한 번의 기동에서 둘이 함께 켜지는지 본다(명세 PM-21).
 *
 * 목차(시스템 프롬프트)와 경로 경계(세션의 샌드박스 스펙)는 서로 다른 길로 주입된다. 한쪽만 배선되면 "목차는 주는데
 * 읽으면 승인 창"이 되므로, 프롬프트에서 뽑은 `<location>`을 **같은 세션의 도구 호출로 실제로 흘려** 본다.
 *
 * "묻지 않는다"는 여기서 승인 요청 0건으로 본다(실제로 흘리는 층): 승인을 청하면 남는 로그(`path_boundary.ask`)와
 * 창에 가는 `confirm` 요청 프레임이 없다. 부정 단언은 양성 장벽 뒤에서만 한다 — 읽기는 도구 결과에 문서 본문이
 * 실려 돌아왔고, 거부는 판정 로그(`path_boundary.denied`)에 규칙 이름이 남았다.
 *
 * 모델 대역·기동·run 도우미는 `test/helpers/scripted-gateway.ts`(번들 스킬 배선 테스트와 함께 쓴다).
 * 닿지 않는 것(실제 LLM이 목차를 보고 읽는가, 커널, 실제 그룹 대화)은 통합 TC-HARN-11~13의 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APPROVAL_DENY_REASON } from "../../src/contracts/security/approval.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";
import {
  GROUP_KEY,
  OWNER_KEY,
  approvalRequests,
  logsOf,
  systemOf,
  toolResultOf,
  useScriptedGateway,
} from "../helpers/scripted-gateway.js";

const REPO_ROOT = fs.realpathSync.native(fileURLToPath(new URL("../..", import.meta.url)));
const GUIDE_DIR = path.join(REPO_ROOT, "docs");
/** The language folder the TOC lists (the settings here have no translation, so the source language). */
const GUIDE_LANG_DIR = path.join(GUIDE_DIR, "ko");

const { cleanups, launch, run } = useScriptedGateway();

describe("가이드 배선 (PM-21) — 실제로 흘려 승인 요청 0건으로 본다", () => {
  it("PM-21 W2 소유자 세션 — 프롬프트의 색인 경로에서 이어진 문서를 승인 없이 읽고, 같은 폴더 쓰기는 승인 없이 거부된다", async () => {
    const { app, client } = await launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);

    const first = await run(client, OWNER_KEY);
    const system = systemOf(first[0]);
    expect(system).toContain("## Using sponge");
    expect(system).toContain("<sponge_guide>");
    // The block names only the index file; the agent opens the docs it lists (same folder) afterwards.
    const index = /<index>(.*?)<\/index>/.exec(system)?.[1];
    expect(index).toBe(path.join(GUIDE_LANG_DIR, "README.md"));
    expect(system).not.toContain("<location>");
    const doc = path.join(path.dirname(index!), "03-gateway.md");
    const firstLine = fs.readFileSync(doc, "utf-8").split("\n")[0]!;
    expect(logsOf(app, "guide.not_found")).toEqual([]);

    // 색인 읽기 — 승인 없이 본문이 돌아온다.
    const readIndex = await run(client, OWNER_KEY, [{ name: "read_file", input: { path: index } }]);
    expect(toolResultOf(readIndex)).toContain("tool_result");

    // 읽기 — 도구가 실행돼 문서 본문이 모델에 돌아간다.
    const read = await run(client, OWNER_KEY, [{ name: "read_file", input: { path: doc } }]);
    expect(toolResultOf(read)).toContain("tool_result");
    expect(toolResultOf(read)).toContain(JSON.stringify(firstLine).slice(1, -1));

    // 쓰기 — 새 파일을 만들려 한다. 열려 있었다면 저장소에 파일이 생긴다.
    const probe = path.join(GUIDE_DIR, "zz-w2-write-probe.md");
    cleanups.push(() => fs.rmSync(probe, { force: true }));
    const write = await run(client, OWNER_KEY, [{ name: "write_file", input: { path: probe, content: "W2" } }]);
    expect(toolResultOf(write)).toContain(APPROVAL_DENY_REASON.hard);
    expect(fs.existsSync(probe)).toBe(false);
    expect(logsOf(app, "path_boundary.denied").map((entry) => entry["rule"])).toEqual(["write-carved-out"]);

    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-21 PM-17 W2 제3자 입력 세션 — 프롬프트에 목차가 없고, 같은 문서 읽기는 승인 없이 거부된다", async () => {
    const { app, client } = await launch();
    const doc = path.join(GUIDE_LANG_DIR, "03-gateway.md");
    const firstLine = fs.readFileSync(doc, "utf-8").split("\n")[0]!;

    const requests = await run(client, GROUP_KEY, [{ name: "read_file", input: { path: doc } }]);
    const system = systemOf(requests[0]);
    expect(system).toContain("Project: alpha");
    for (const absent of ["## Using sponge", "<sponge_guide>", GUIDE_DIR]) expect(system, absent).not.toContain(absent);

    expect(toolResultOf(requests)).toContain(APPROVAL_DENY_REASON.thirdPartyOutside);
    expect(toolResultOf(requests)).not.toContain(JSON.stringify(firstLine).slice(1, -1));
    expect(logsOf(app, "path_boundary.denied").map((entry) => entry["rule"])).toEqual(["third-party-outside"]);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("W3 가이드가 없는 설치 위치 — Gateway는 뜨고, 소유자 세션 프롬프트에 사용법 구획이 없다. guide.not_found(no_dir) 1건", async () => {
    const installRoot = makeTempDir("sponge-no-guide-");
    cleanups.push(() => cleanupDir(installRoot));
    fs.mkdirSync(path.join(installRoot, "prompts"));

    const { app, client } = await launch({ installRoot });
    expect(app.exits).toEqual([]);
    expect((await client.request("system.ping"))["ok"]).toBe(true);
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);

    const system = systemOf((await run(client, OWNER_KEY))[0]);
    expect(system).toContain("## Workspace");
    for (const absent of ["## Using sponge", "<sponge_guide>", "see the index below"]) expect(system, absent).not.toContain(absent);

    const notFound = logsOf(app, "guide.not_found");
    expect(notFound).toHaveLength(1);
    expect(notFound[0]).toMatchObject({ level: "warn", installRoot, reason: "no_dir" });
  });
});
