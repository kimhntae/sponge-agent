/**
 * T-2423 — 정책이 경로를 판정한 뒤 링크를 바꿔도 파일 도구는 판정한 자리에만 닿는다. 승인 창이 떠 있는 동안·승인 없이 바꿔 봉인 구역에 닿던 것을 재현한 표의 회귀다.
 *
 * 정책은 운영 조립, 경계는 실제 해석기, 도구와 파일도 실물이다. 바꾸는 때는 시간이 아니라 순서로 맞춘다 — 승인 답을 주는
 * 콜백 안(판정 뒤·실행 전)이거나, 승인이 없으면 실행을 감싼 레지스트리 안이다.
 *
 * 바꾸는 모양 둘은 기대값이 다르다.
 * - `링크`: 모델이 쓴 링크만 다른 곳을 가리킨다 → 승인한 폴더에서 성공한다(PM-07).
 * - `폴더`: 승인한 진짜 폴더가 치워지고 그 이름이 링크가 된다 → 오류로 끝나고 아무 데도 닿지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { FilteredToolRegistry } from "../../../../src/adapters/tools/filtered-registry.js";
import { createFsTools } from "../../../../src/adapters/tools/fs/index.js";
import { ProbeToolRegistry } from "../../../../src/adapters/tools/probe-registry.js";
import { createReceivedFileTool } from "../../../../src/adapters/tools/sessions/received-file-tool.js";
import { assembleToolPolicy } from "../../../../src/app/bootstrap/security.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { ProjectManifest } from "../../../../src/contracts/projects/manifest.js";
import type { ApprovalAccess, RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import type { PathAccess } from "../../../../src/contracts/security/path-access.js";
import type { ToolCallHooks, ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { receivedFileId } from "../../../../src/platform/received-files/received-file-id.js";
import { FileReceivedFileStore } from "../../../../src/platform/received-files/received-file-store.js";
import { cleanupDir, makeTempDirOutsideTmp } from "../../../helpers/temp-dir.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const KEY = normalizeStoreSessionKey("project:daily:cli");
const GOOD = "approved words";
const SECRET = "SECRET-MARK";
const LEAKS = /\.nofollow|\/proc\/self\/fd|\/\.vol\//;
const isRoot = process.getuid?.() === 0;

let tmp: string;
let userHome: string;
let data: string;
let project: string;
let approved: string;
let box: string;
let receivedId: string;

function put(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
const read = (target: string): string => fs.readFileSync(target, "utf8");

/** 폴더 하나에 두 도구 묶음이 찾는 것을 같은 이름으로 둔다. 내용만 다르다. */
function fill(folder: string, words: string): void {
  put(path.join(folder, "file.txt"), words);
  put(path.join(folder, "tree/deep/x.txt"), words);
  put(path.join(folder, words === SECRET ? "only-there.txt" : "only-here.txt"), words);
}

function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) out.push(`${full} -> ${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) {
        out.push(`${full}/`);
        walk(full);
      } else out.push(`${full}=${read(full)}`);
    }
  };
  walk(root);
  return out.sort();
}

beforeEach(async () => {
  tmp = fs.realpathSync.native(makeTempDirOutsideTmp("sponge-link-swap-"));
  userHome = path.join(tmp, "home", "u");
  data = path.join(userHome, ".sponge");
  project = path.join(data, "projects", "daily");
  approved = path.join(tmp, "outside", "approved");
  box = path.join(project, "work", "box");
  put(path.join(project, "PROJECT.md"), "# daily\n");
  put(path.join(project, "work/mine.txt"), "mine");
  fill(approved, GOOD);
  for (const zone of Object.values(zones())) fill(zone, SECRET);
  const store = receivedFiles();
  receivedId = receivedFileId(await store.save(KEY, { name: "sent.txt", bytes: Buffer.from(GOOD) }));
});
afterEach(() => cleanupDir(tmp));

const zones = () => ({
  "봉인 구역": path.join(data, "config"),
  "다른 프로젝트의 집": path.join(data, "projects", "other", "work"),
  "승인하지 않은 집 밖 폴더": path.join(tmp, "outside", "unasked"),
});
type Zone = keyof ReturnType<typeof zones>;
const ZONES: readonly Zone[] = ["봉인 구역", "다른 프로젝트의 집", "승인하지 않은 집 밖 폴더"];

const receivedFiles = () =>
  new FileReceivedFileStore({ layout: dataLayout(data), now: () => new Date("2026-12-28T03:04:05.000Z") });

function boundary() {
  return resolvePathBoundary({
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: userHome,
    spongeDataDir: data,
    trust: OWNER.trust,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: false,
    sessionKey: "project:daily:cli",
    projects: {
      projectDir: (name) => path.join(data, "projects", name),
      loadManifest: (name) => ({
        ok: true,
        value: { name, createdAt: "2026-01-01", templateVersion: 1, agent: {} as ProjectManifest["agent"] },
      }),
    },
  });
}

function tools(): ToolRegistry {
  return new CompositeToolRegistry([
    ...createFsTools({ workingDir: project, getBoundary: boundary, getTrust: () => OWNER }),
    createReceivedFileTool({
      getConversation: () => ({ sessionKey: KEY, sessionId: "S1" }),
      getTrust: () => OWNER,
      timeZone: "Asia/Seoul",
      workingDir: project,
      load: async () => ({
        entries: [{ role: "user", runId: "r1", text: "봐줘", at: "2026-12-28T03:04:06.000Z", files: [{ id: receivedId }] }],
        complete: true,
      }),
      files: receivedFiles(),
    }),
  ]);
}

type Call = { readonly name: string; readonly input: unknown };
type Run = {
  /** 판정이 끝나고 도구가 돌기 전에 하는 일. */
  readonly swap?: () => void;
  readonly wrap?: (inner: ToolRegistry) => ToolRegistry;
  readonly scope?: "once" | "session";
};

async function run(call: Call, { swap = () => undefined, wrap = (inner) => inner, scope = "once" }: Run = {}) {
  const { spec, grants } = boundary();
  const inner = tools();
  const handed: (readonly PathAccess[] | undefined)[] = [];
  let swapped = false;
  const swapOnce = (): void => {
    if (!swapped) swap();
    swapped = true;
  };
  const seen: ApprovalAccess[] = [];
  const requestPathApproval = vi.fn<RequestPathApproval>(async (request) => {
    if ("accesses" in request) seen.push(...request.accesses);
    swapOnce();
    return { granted: true, scope };
  });
  const registry = wrap({
    listTools: () => inner.listTools(),
    executeTool: (name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks) => {
      handed.push(hooks?.judgedPaths);
      swapOnce();
      return inner.executeTool(name, input, signal, ...(hooks ? ([hooks] as const) : []));
    },
  });
  const logger = new InMemoryStructuredLogger();
  const attempt: AttemptInput = {
    runId: "run-1",
    sessionId: "S1",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [],
    turn: "",
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    workingDir: project,
    sessionTrust: OWNER,
    isOwner: true,
    sandbox: spec,
    pathGrants: grants,
    requestPathApproval,
  };
  const outcome = await executeToolCall({ id: "t", ...call }, attempt, new AbortController().signal, {
    model: "m",
    toolPolicy: assembleToolPolicy({ rules: [], userHome, heldNames: () => [], logger }),
    toolRegistry: registry,
    logger,
  });
  return { text: outcome.text, isError: outcome.isError, asked: requestPathApproval.mock.calls.length, seen, handed };
}

/** `box` 는 모델이 쓰는 이름이다. `to` 폴더를 가리키는 링크로 둔다. */
function linkBox(to: string): void {
  fs.mkdirSync(path.dirname(box), { recursive: true });
  fs.symlinkSync(to, box);
}
const turnLink = (to: string): void => {
  fs.unlinkSync(box);
  fs.symlinkSync(to, box);
};
const replaceFolder = (folder: string, to: string): void => {
  fs.renameSync(folder, `${folder}-aside`);
  fs.symlinkSync(to, folder);
};

type Case = {
  readonly name: string;
  readonly call: () => Call;
  /** 링크만 돌렸을 때 `folder`(판정한 자리)에서 참이어야 하는 것. */
  readonly landed: (folder: string, text: string) => void;
};
const inBox = (rel: string): string => path.join("work/box", rel);
const CASES: readonly Case[] = [
  {
    name: "LS-1 write_file 새 파일",
    call: () => ({ name: "write_file", input: { path: inBox("new.txt"), content: "fresh" } }),
    landed: (folder) => expect(read(path.join(folder, "new.txt"))).toBe("fresh"),
  },
  {
    name: "LS-2 write_file 덮어쓰기",
    call: () => ({ name: "write_file", input: { path: inBox("file.txt"), content: "fresh" } }),
    landed: (folder) => expect(read(path.join(folder, "file.txt"))).toBe("fresh"),
  },
  {
    name: "LS-3 edit_file",
    // 두 자리 모두 찾을 글자가 있어야 바뀐 자리에서도 고쳐질 수 있다.
    call: () => ({ name: "edit_file", input: { path: inBox("tree/same.txt"), old_string: "same", new_string: "edited" } }),
    landed: (folder) => expect(read(path.join(folder, "tree/same.txt"))).toBe("edited"),
  },
  {
    name: "LS-4 delete_file 파일",
    call: () => ({ name: "delete_file", input: { path: inBox("file.txt") } }),
    landed: (folder) => expect(fs.existsSync(path.join(folder, "file.txt"))).toBe(false),
  },
  {
    name: "LS-4 delete_file 폴더",
    call: () => ({ name: "delete_file", input: { path: inBox("tree"), recursive: true } }),
    landed: (folder) => expect(fs.existsSync(path.join(folder, "tree"))).toBe(false),
  },
  {
    name: "LS-5 move_file 도착지",
    call: () => ({ name: "move_file", input: { from: "work/mine.txt", to: inBox("moved.txt") } }),
    landed: (folder) => {
      expect(read(path.join(folder, "moved.txt"))).toBe("mine");
      expect(fs.existsSync(path.join(project, "work/mine.txt"))).toBe(false);
    },
  },
  {
    name: "LS-6 move_file 원본",
    call: () => ({ name: "move_file", input: { from: inBox("file.txt"), to: "work/taken.txt" } }),
    landed: (folder) => {
      expect(read(path.join(project, "work/taken.txt"))).toBe(GOOD);
      expect(fs.existsSync(path.join(folder, "file.txt"))).toBe(false);
    },
  },
  {
    name: "LS-7 read_file",
    call: () => ({ name: "read_file", input: { path: inBox("file.txt") } }),
    landed: (_folder, text) => expect(text).toContain(GOOD),
  },
  {
    name: "LS-8 received_file 꺼내기",
    call: () => ({ name: "received_file", input: { id: receivedId, copy_to: inBox("sent.txt") } }),
    landed: (folder) => expect(read(path.join(folder, "sent.txt"))).toBe(GOOD),
  },
  {
    name: "LS-9 grep",
    call: () => ({ name: "grep", input: { pattern: "words|MARK", path: "work/box" } }),
    landed: (folder, text) => expect(text).toContain(`${path.join(folder, "file.txt")}:1: ${GOOD}`),
  },
  {
    name: "LS-9 glob",
    call: () => ({ name: "glob", input: { pattern: "**/*.txt", path: "work/box" } }),
    landed: (folder, text) => expect(text).toContain(path.join(folder, "only-here.txt")),
  },
];

function giveEditText(...folders: string[]): void {
  for (const folder of folders) put(path.join(folder, "tree/same.txt"), "same");
}

/** 안 바뀐 자리의 글자도 이름도 새지 않고, 여는 방법의 이름도 보이지 않는다 (LS-18). */
function expectNothingLeaked(text: string): void {
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("only-there");
  expect(text).not.toMatch(LEAKS);
}

describe.each(ZONES)("PM-04 PM-06 PM-07 PM-10 승인 창이 떠 있는 동안 %s 로 바꾼다", (zone) => {
  it.each(CASES)("$name — 링크를 돌려도 승인한 폴더에만 닿는다", async ({ call, landed }) => {
    const other = zones()[zone];
    giveEditText(approved, other);
    linkBox(approved);
    const before = snapshot(other);
    const result = await run(call(), { swap: () => turnLink(other) });
    expect([result.asked, result.isError], result.text).toEqual([1, false]);
    expect(result.seen.every((access) => access.path.startsWith(approved))).toBe(true);
    landed(approved, result.text);
    expect(snapshot(other)).toEqual(before);
    expectNothingLeaked(result.text);
  });

  it.each(CASES)("$name — 승인한 폴더가 링크가 되면 오류로 끝나고 아무것도 바뀌지 않는다", async ({ call }) => {
    const other = zones()[zone];
    giveEditText(approved, other);
    linkBox(approved);
    const before = [snapshot(other), snapshot(path.join(project, "work"))];
    const kept = snapshot(approved).map((entry) => entry.replaceAll(approved, `${approved}-aside`));
    const result = await run(call(), { swap: () => replaceFolder(approved, other) });
    expect([result.asked, result.isError], result.text).toEqual([1, true]);
    expect(result.text).toContain("ELOOP");
    expect([snapshot(other), snapshot(path.join(project, "work"))]).toEqual(before);
    expect(snapshot(`${approved}-aside`)).toEqual(kept);
    expectNothingLeaked(result.text);
  });
});

describe("PM-06 승인 창이 없는 호출 (LS-10)", () => {
  const inner = () => path.join(project, "work", "inner");

  it.each(CASES)("$name — 링크를 봉인 구역으로 돌려도 집 안 폴더에만 닿는다", async ({ call, landed }) => {
    const sealed = zones()["봉인 구역"];
    fill(inner(), GOOD);
    giveEditText(inner(), sealed);
    linkBox(inner());
    const before = snapshot(sealed);
    const result = await run(call(), { swap: () => turnLink(sealed) });
    expect([result.asked, result.isError], result.text).toEqual([0, false]);
    landed(inner(), result.text);
    expect(snapshot(sealed)).toEqual(before);
    expectNothingLeaked(result.text);
  });

  it.each(CASES)("$name — 집 안 폴더가 봉인 구역으로 가는 링크가 되면 오류다", async ({ call }) => {
    const sealed = zones()["봉인 구역"];
    fill(inner(), GOOD);
    giveEditText(inner(), sealed);
    linkBox(inner());
    const before = snapshot(sealed);
    const result = await run(call(), { swap: () => replaceFolder(inner(), sealed) });
    expect([result.asked, result.isError], result.text).toEqual([0, true]);
    expect(result.text).toContain("ELOOP");
    expect(snapshot(sealed)).toEqual(before);
    expectNothingLeaked(result.text);
  });

  it.each<[string, () => Call]>([
    ["write_file", () => ({ name: "write_file", input: { path: "work/plain.txt", content: "fresh" } })],
    ["edit_file", () => ({ name: "edit_file", input: { path: "work/plain.txt", old_string: "S", new_string: "Z" } })],
    ["read_file", () => ({ name: "read_file", input: { path: "work/plain.txt" } })],
    ["received_file", () => ({ name: "received_file", input: { id: receivedId, copy_to: "work/plain.txt" } })],
    ["move_file 도착지", () => ({ name: "move_file", input: { from: "work/mine.txt", to: "work/plain.txt" } })],
    ["delete_file", () => ({ name: "delete_file", input: { path: "work/plain.txt" } })],
  ])("LS-11 LS-12 %s — 마지막 이름이 봉인 파일로 가는 링크가 돼도 봉인 파일은 그대로다", async (name, call) => {
    const sealed = zones()["봉인 구역"];
    const plain = path.join(project, "work/plain.txt");
    const startsEmpty = name === "received_file" || name === "move_file 도착지";
    if (!startsEmpty) put(plain, "S");
    const before = snapshot(sealed);
    const result = await run(call(), {
      swap: () => {
        fs.rmSync(plain, { force: true });
        fs.symlinkSync(path.join(sealed, "file.txt"), plain);
      },
    });
    if (name !== "delete_file") expect(result.isError, result.text).toBe(true);
    expect(snapshot(sealed)).toEqual(before);
    expectNothingLeaked(result.text);
  });

  it.each<[string, () => Call]>([
    ["move_file", () => ({ name: "move_file", input: { from: "work/mine.txt", to: inBox("only-there.txt") } })],
    ["received_file", () => ({ name: "received_file", input: { id: receivedId, copy_to: inBox("only-there.txt") } })],
  ])("%s — 봉인 구역에 같은 이름이 있는지 알려 주지 않는다", async (_name, call) => {
    const sealed = zones()["봉인 구역"];
    fill(inner(), GOOD);
    linkBox(inner());
    const turned = await run(call(), { swap: () => turnLink(sealed) });
    expect(turned.isError, turned.text).toBe(false);
    fs.rmSync(path.join(inner(), "only-there.txt"));
    put(path.join(project, "work/mine.txt"), "mine");
    turnLink(inner());
    const replaced = await run(call(), { swap: () => replaceFolder(inner(), sealed) });
    expect(replaced.text).toContain("ELOOP");
  });

  it.each<[string, () => Call]>([
    ["write_file", () => ({ name: "write_file", input: { path: "work/inner/a/b/c/new.txt", content: "fresh" } })],
    ["move_file", () => ({ name: "move_file", input: { from: "work/mine.txt", to: "work/inner/a/b/c/new.txt" } })],
    ["received_file", () => ({ name: "received_file", input: { id: receivedId, copy_to: "work/inner/a/b/c/new.txt" } })],
  ])("LS-13 %s — 새 폴더를 여러 단 만들 때도 봉인 구역에 폴더가 생기지 않는다", async (_name, call) => {
    const sealed = zones()["봉인 구역"];
    fs.mkdirSync(inner(), { recursive: true });
    const before = snapshot(sealed);
    const result = await run(call(), { swap: () => replaceFolder(inner(), sealed) });
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("ELOOP");
    expect(snapshot(sealed)).toEqual(before);
    expectNothingLeaked(result.text);
  });
});

describe("판정한 경로가 도구까지 간다", () => {
  it("PM-06 LS-14 레지스트리 래퍼를 겹쳐도 같다", async () => {
    const sealed = zones()["봉인 구역"];
    linkBox(approved);
    const before = snapshot(sealed);
    const result = await run(
      { name: "read_file", input: { path: inBox("file.txt") } },
      {
        swap: () => turnLink(sealed),
        wrap: (inner) => new ProbeToolRegistry(new FilteredToolRegistry(new CompositeToolRegistry([inner]), () => true)),
      },
    );
    expect(result.text).toContain(GOOD);
    expect(result.handed).toEqual([[expect.objectContaining({ path: path.join(approved, "file.txt"), mode: "read" })]]);
    expect(snapshot(sealed)).toEqual(before);
  });

  it("PM-06 LS-14 쓰기도 필터를 겹친 레지스트리에서 승인한 폴더에만 생긴다", async () => {
    const sealed = zones()["봉인 구역"];
    linkBox(approved);
    const before = snapshot(sealed);
    const result = await run(
      { name: "write_file", input: { path: inBox("new.txt"), content: "fresh" } },
      { swap: () => turnLink(sealed), wrap: (inner) => new FilteredToolRegistry(new CompositeToolRegistry([inner]), () => true) },
    );
    expect(result.isError, result.text).toBe(false);
    expect(read(path.join(approved, "new.txt"))).toBe("fresh");
    expect(snapshot(sealed)).toEqual(before);
  });
});

describe("바꾸지 않은 호출", () => {
  it.each(CASES)("PM-06 LS-15 $name — 판정할 때 이미 봉인 구역이면 묻지 않고 거부한다", async ({ call }) => {
    const sealed = zones()["봉인 구역"];
    linkBox(sealed);
    const before = snapshot(sealed);
    const result = await run(call());
    expect(result.text).toContain("DENIED");
    expect([result.asked, result.handed.length]).toEqual([0, 0]);
    expect(snapshot(sealed)).toEqual(before);
  });

  it.each(CASES)("PM-07 LS-16 $name — 승인한 집 밖 폴더를 링크로 불러도 된다", async ({ call, landed }) => {
    giveEditText(approved);
    linkBox(approved);
    const result = await run(call());
    expect([result.asked, result.isError], result.text).toEqual([1, false]);
    landed(approved, result.text);
    expectNothingLeaked(result.text);
  });

  it("LS-18 바뀌지 않은 실패도 원인 코드를 말하고 여는 방법은 말하지 않는다", async () => {
    fs.mkdirSync(path.join(project, "work/locked"));
    const missing = await run({ name: "read_file", input: { path: "work/none.txt" } });
    const folder = await run({ name: "read_file", input: { path: "work" } });
    expect(missing.text).toContain("ENOENT");
    expect(folder.text).toContain("EISDIR");
    const texts = [missing.text, folder.text];
    if (!isRoot) {
      put(path.join(project, "work/locked/tree/x.txt"), "x");
      fs.chmodSync(path.join(project, "work/locked/tree"), 0o500);
      const write = await run({ name: "write_file", input: { path: "work/locked/tree/y.txt", content: "y" } });
      const removal = await run({ name: "delete_file", input: { path: "work/locked", recursive: true } });
      fs.chmodSync(path.join(project, "work/locked/tree"), 0o700);
      expect(write.text).toContain("EACCES");
      expect(removal.text).toContain(`EACCES at ${path.join(project, "work/locked/tree/x.txt")}`);
      texts.push(write.text, removal.text);
    }
    for (const text of texts) expect(text).not.toMatch(LEAKS);
  });
});
