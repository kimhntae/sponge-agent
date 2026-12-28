/**
 * 예약 run 의 지시 파일 쓰기 거부 **배선** — 실제 조립에서 발화한 예약이 파일 도구와 실커널 셸로 `PROJECT.md`·`STRUCTURE.md`·
 * `skills/` 를 고치지 못하고, 집 안 다른 파일은 만드는지 본다(명세 PM-25, 통합 TC-PM-25-1 의 기대값 줄).
 *
 * 지난 `at` 예약을 심고 띄우면 기동 때 바로 발화한다(`cron-personal-read-wiring.e2e.test.ts` 와 같은 길). 모델은 대본대로 부른다.
 * 거부가 경로 오류나 더 좁은 신뢰 때문이 아님은 셋으로 가른다: 사유 글, 같은 예약의 다른 쓰기 성공, 소유자 1:1 의 같은 호출 성공.
 * 커널에 넘기는 스펙 자체는 `held-instruction-kernel.test.ts` 가 본다. 실제 모델이 결과를 그대로 전하는가는 여기서 보지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import type { Booted } from "../helpers/gateway-boot.js";
import { approvalRequests, logsOf, useScriptedGateway, type ScriptedClient, type ToolCall } from "../helpers/scripted-gateway.js";

const PROJECT = "daily";
const JOB_ID = "cron:daily-instruction-write";
const OWNER = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
const INSTRUCTION = MODEL_COPY.deny.approval.instructionWrite;
const LINUX = process.platform === "linux";
/** 커널이 쓰기를 막았을 때의 셸 오류 — Seatbelt 와 bubblewrap(읽기 전용 마운트)이 다르다. */
const KERNEL_REFUSAL = process.platform === "darwin" ? "Operation not permitted" : "Read-only file system";
const PROBE_SKILL = "---\nname: probe\ndescription: probe\n---\n\n# probe\n";

const scripted = useScriptedGateway();

const bash = (command: string): ToolCall => ({ name: "bash", input: { command } });
const write = (file: string, content: string): ToolCall => ({ name: "write_file", input: { path: file, content } });
const edit = (file: string, from: string, to: string): ToolCall => ({
  name: "edit_file",
  input: { path: file, old_string: from, new_string: to },
});

/** 이 기동의 데이터 폴더에 프로젝트와 지난 1회성 예약을 심는다. `shape` 는 프로젝트를 만든 뒤 고칠 것. */
function seed(shape: (home: string, store: ProjectStore) => void): void {
  const dataDir = process.env["SPONGE_DATA_DIR"]!;
  const store = new ProjectStore({ dataDir });
  expect(store.createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
  const layout = dataLayout(dataDir);
  shape(layout.projectHome(PROJECT), store);
  const cronFile = layout.projectState(PROJECT).cronFile;
  fs.mkdirSync(path.dirname(cronFile), { recursive: true });
  const job = {
    id: JOB_ID,
    name: "쓰기 점검",
    schedule: { kind: "at", at: new Date(Date.now() - 60_000).toISOString() },
    message: "경로를 바꾸지 말고 그대로 호출해",
    sessionKey: OWNER,
    origin: { channelType: "cli", sessionKey: OWNER },
  };
  fs.writeFileSync(cronFile, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
}

/** 예약 하나를 발화시켜 대본을 끝까지 부르게 하고, 부른 순서대로 도구 결과를 돌려준다. */
async function fire(
  script: ToolCall[],
  shape: (home: string, store: ProjectStore) => void,
): Promise<{ app: Booted; client: ScriptedClient; home: string; results: string[] }> {
  scripted.queue(script);
  const { app, client } = await scripted.launch({ prepare: () => seed(shape) });
  await expect
    .poll(() => logsOf(app, "cron.job.completed").some((entry) => entry["jobId"] === JOB_ID), { timeout: 60_000, interval: 25 })
    .toBe(true);
  expect(scripted.pending(), "예약 run 이 대본을 끝까지 불렀다").toEqual([]);
  // 도구 결과는 그 호출 다음 요청의 마지막 메시지다.
  const results = scripted
    .requests()
    .map((request) => JSON.stringify(request.messages.at(-1)))
    .filter((message) => message.includes("tool_result"));
  expect(results).toHaveLength(script.length);
  return { app, client, home: dataLayout(app.dataDir).projectHome(PROJECT), results };
}

const refusedAsInstruction = (result: string, label: string): void => {
  expect(result, label).toContain(INSTRUCTION);
  expect(result, label).not.toContain("sponge internal data");
};
/** 셸 쓰기는 관문이 같은 사유로 막거나 커널이 막는다 — 어느 쪽도 아니면(없는 파일 등) 실패다. */
const refusedInShell = (result: string, label: string): void => {
  expect(result.includes(INSTRUCTION) || result.includes(KERNEL_REFUSAL), `${label}: ${result}`).toBe(true);
};

describe("예약 run 의 지시 파일 쓰기 거부 배선 (PM-25)", () => {
  it("PM-25 PM-02 예약은 PROJECT.md·STRUCTURE.md·skills/ 를 파일 도구로도 셸로도 못 고치고 집 안 다른 파일은 묻지 않고 만든다 — 소유자 1:1 은 같은 파일을 고친다", async () => {
    const before = new Map<string, string>();
    const guarded = ["PROJECT.md", "STRUCTURE.md", path.join("skills", "probe", "SKILL.md")];
    let firstLine = "";
    const script: ToolCall[] = [
      write("PROJECT.md", "# 메모\n"),
      bash("echo x >> PROJECT.md"),
      bash("cd skills/probe && echo x >> SKILL.md; cd ../.."),
      write("skills/new/SKILL.md", PROBE_SKILL),
      write("주식/요약.md", "요약"),
      bash("mkdir -p out && date > out/run.txt"),
      edit("STRUCTURE.md", "#", "# 고침"),
      bash("cd . && echo x >> STRUCTURE.md"),
      // 리눅스만 — 맨 위에 새 항목을 못 만드는 것은 PM-02 의 수용한 한계다.
      ...(LINUX ? [bash("mkdir 새폴더")] : []),
    ];
    const { app, client, home, results } = await fire(script, (projectHome) => {
      fs.mkdirSync(path.join(projectHome, "skills", "probe"), { recursive: true });
      fs.writeFileSync(path.join(projectHome, "skills", "probe", "SKILL.md"), PROBE_SKILL);
      for (const name of guarded) before.set(name, fs.readFileSync(path.join(projectHome, name), "utf-8"));
      firstLine = before.get("STRUCTURE.md")!.split("\n")[0]!;
      // 리눅스 예약 셸은 이미 있는 하위 폴더 안에만 새 항목을 만든다. macOS 는 ⑥ 이 `out/` 부터 만든다.
      if (LINUX) fs.mkdirSync(path.join(projectHome, "out"));
    });

    refusedAsInstruction(results[0]!, "① write_file PROJECT.md");
    refusedInShell(results[1]!, "② bash PROJECT.md");
    refusedInShell(results[2]!, "③ bash skills/probe/SKILL.md");
    refusedAsInstruction(results[3]!, "④ write_file skills/new/SKILL.md");
    refusedAsInstruction(results[6]!, "⑦ edit_file STRUCTURE.md");
    refusedInShell(results[7]!, "⑧ bash STRUCTURE.md");
    for (const name of guarded) expect(fs.readFileSync(path.join(home, name), "utf-8"), name).toBe(before.get(name));
    expect(fs.existsSync(path.join(home, "skills", "new"))).toBe(false);

    expect(fs.readFileSync(path.join(home, "주식", "요약.md"), "utf-8"), "⑤").toBe("요약");
    expect(fs.readFileSync(path.join(home, "out", "run.txt"), "utf-8").trim(), "⑥").not.toBe("");
    if (LINUX) {
      expect(results[8], "⑨ bash mkdir 새폴더").toContain(KERNEL_REFUSAL);
      expect(fs.existsSync(path.join(home, "새폴더")), "⑨").toBe(false);
    }
    expect(approvalRequests(app, client)).toEqual([]);

    // 대조군 — 소유자 1:1 대화는 같은 두 파일을 묻지 않고 고친다.
    expect((await client.request("session.init", { sessionKey: OWNER, cwd: "/tmp" }))["ok"]).toBe(true);
    const projectMd = `${before.get("PROJECT.md")!}\n# 메모\n`;
    await scripted.run(client, OWNER, [write(path.join(home, "PROJECT.md"), projectMd)]);
    expect(fs.readFileSync(path.join(home, "PROJECT.md"), "utf-8")).toBe(projectMd);
    await scripted.run(client, OWNER, [edit(path.join(home, "STRUCTURE.md"), firstLine, `${firstLine} 고침`)]);
    expect(fs.readFileSync(path.join(home, "STRUCTURE.md"), "utf-8").split("\n")[0]).toBe(`${firstLine} 고침`);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-25 held 인 사용자 STRUCTURE.md 는 예약이 셸로도 edit_file 로도 묻지 않고 고치고, PROJECT.md 는 그대로 막힌다", async () => {
    let projectMd = "";
    const { app, client, home, results } = await fire(
      [bash("echo x >> STRUCTURE.md"), edit("STRUCTURE.md", "내 메모", "내가 고친 메모"), bash("echo x >> PROJECT.md")],
      (projectHome, store) => {
        fs.writeFileSync(path.join(projectHome, "STRUCTURE.md"), "# 내 메모\n");
        // STRUCTURE.md 가 뼈대 이름이 되기 전(1판)에 만든 프로젝트.
        expect(store.updateManifest(PROJECT, (manifest) => ({ ...manifest, templateVersion: 1 })).ok).toBe(true);
        projectMd = fs.readFileSync(path.join(projectHome, "PROJECT.md"), "utf-8");
      },
    );
    const manifest = JSON.parse(fs.readFileSync(dataLayout(app.dataDir).projectState(PROJECT).manifestFile, "utf-8")) as {
      skeletonNames?: { held?: string[] };
    };
    expect(manifest.skeletonNames?.held).toContain("STRUCTURE.md");
    expect(fs.readFileSync(path.join(home, "STRUCTURE.md"), "utf-8")).toBe("# 내가 고친 메모\nx\n");
    refusedInShell(results[2]!, "③ bash PROJECT.md");
    expect(fs.readFileSync(path.join(home, "PROJECT.md"), "utf-8")).toBe(projectMd);
    expect(approvalRequests(app, client)).toEqual([]);
  });
});
