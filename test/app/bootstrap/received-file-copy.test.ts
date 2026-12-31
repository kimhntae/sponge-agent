/**
 * T-2409 PB — `received_file` 로 꺼내는 목적지가 그 세션의 쓰기 규칙을 그대로 지난다. 실제 조립·정책·저장소로 보고, 홈은 가짜다.
 * 거부는 모두 "파일도 상위 폴더도 생기지 않는다"까지 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { receivedFileId } from "../../../src/platform/received-files/received-file-id.js";
import { FileReceivedFileStore } from "../../../src/platform/received-files/received-file-store.js";
import { makeAssembledSession } from "../../helpers/assembled-session.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const DENIED = "DENIED by tool policy";
const BYTES = Buffer.from("PK\x03\x04\0zip", "latin1");
const PROJECT = ".sponge/projects/main";

let tmp: string;
let home: string;
let id: string;
let store: FileReceivedFileStore;
const at = (rel: string): string => path.join(home, rel);
const listing = (): string[] => (fs.readdirSync(home, { recursive: true }) as string[]).sort();

beforeEach(async () => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-received-copy-"));
  home = path.join(tmp, "home");
  for (const dir of [".ssh", "Documents", `${PROJECT}/work`, ".sponge/projects/other/work", ".sponge/config"]) fs.mkdirSync(at(dir), { recursive: true });
  store = new FileReceivedFileStore({ layout: dataLayout(at(".sponge")) });
  id = receivedFileId(await store.save(normalizeStoreSessionKey("project:main:cli"), { name: "a.zip", bytes: BYTES }));
});
afterEach(() => cleanupDir(tmp));

async function copyTo(copy_to: string, options: Parameters<typeof makeAssembledSession>[1] = {}) {
  const session = makeAssembledSession(home, {
    answer: "deny",
    ...options,
    received: {
      receivedFiles: store,
      conversationRecords: async () => ({ entries: [{ role: "user", runId: "r0", text: "[파일 1개]", files: [{ id }] }], complete: true }),
    },
  });
  try {
    return { text: await session.call("received_file", { id, copy_to }), asked: session.requests() };
  } finally {
    await session.shellManager.disposeAll();
  }
}
async function expectDenied(copy_to: string): Promise<void> {
  const before = listing();
  const { text, asked } = await copyTo(copy_to, { answer: "once" });
  expect(text, copy_to).toContain(DENIED);
  expect(asked, copy_to).toHaveLength(0);
  expect(listing()).toEqual(before);
}

describe("받은 파일 꺼내기의 쓰기 규칙 (T-2409)", () => {
  it("PB1 PM-02 집의 작업 폴더로는 묻지 않고 꺼내고, 원본이 남는다", async () => {
    const target = at(`${PROJECT}/work/new/a.zip`);
    const { text, asked } = await copyTo(target);
    expect(asked).toHaveLength(0);
    expect(text).toContain(target);
    expect(fs.readFileSync(target).equals(BYTES)).toBe(true);
    expect(await store.find(normalizeStoreSessionKey("project:main:cli"), id)).toMatchObject({ size: BYTES.length });
  });

  it("PB2 WM-03 집 바로 아래로는 묻지 않고 거부한다", () => expectDenied(at(`${PROJECT}/a.zip`)));

  it("PB3 내용을 검사하는 파일 자리로는, 있든 없든, 묻지 않고 거부한다", async () => {
    const watched = ["PROJECT.md", "todo.md", "memory.md", "skills/x/SKILL.md", "work/CLAUDE.md", "work/AGENTS.md"];
    for (const rel of watched) await expectDenied(at(`${PROJECT}/${rel}`));
    for (const rel of watched) {
      fs.mkdirSync(path.dirname(at(`${PROJECT}/${rel}`)), { recursive: true });
      fs.writeFileSync(at(`${PROJECT}/${rel}`), "먼저");
      await expectDenied(at(`${PROJECT}/${rel}`));
      expect(fs.readFileSync(at(`${PROJECT}/${rel}`), "utf8")).toBe("먼저");
    }
  });

  it("PB4 PM-06 봉인 구역으로는, 링크를 거쳐도, 묻지 않고 거부한다", async () => {
    fs.symlinkSync(at(".ssh"), at(`${PROJECT}/work/link`));
    for (const rel of [".sponge/state/x/a.zip", ".sponge/config/a.zip", ".ssh/a.zip", `${PROJECT}/work/link/a.zip`]) await expectDenied(at(rel));
  });

  it("PB5 PM-10 다른 프로젝트의 집으로는 묻지 않고 거부한다", () => expectDenied(at(".sponge/projects/other/work/a.zip")));

  it("PB6 집 밖은 목적지를 보이며 한 번 묻고, 답대로 한다", async () => {
    const target = at("Documents/new/a.zip");
    const before = listing();
    const refused = await copyTo(target, { answer: "deny" });
    expect(refused.asked).toHaveLength(1);
    expect(JSON.stringify(refused.asked[0])).toContain("Documents/new");
    expect(listing()).toEqual(before);
    const allowed = await copyTo(target, { answer: "once" });
    expect(allowed.asked).toHaveLength(1);
    expect(fs.readFileSync(target).equals(BYTES)).toBe(true);
  });

  it("PB8 memory/ 아래의 새 이름은 묻지 않고 되고, 있는 파일은 그대로 두고 실패한다", async () => {
    const target = at(`${PROJECT}/memory/new.md`);
    expect((await copyTo(target)).asked).toHaveLength(0);
    expect(fs.readFileSync(target).equals(BYTES)).toBe(true);
    fs.writeFileSync(target, "먼저");
    expect((await copyTo(target)).text).toContain("never overwritten");
    expect(fs.readFileSync(target, "utf8")).toBe("먼저");
  });

  it("PB9 같은 목적지를 move_file 로 옮겨도 판정이 같다", async () => {
    const targets = [`${PROJECT}/work/m.zip`, `${PROJECT}/m.zip`, `${PROJECT}/todo.md`, `${PROJECT}/memory/m.md`, ".sponge/config/m.zip", ".sponge/projects/other/work/m.zip", "Documents/m.zip"];
    const verdicts: string[] = [];
    for (const rel of targets) {
      const copied = await copyTo(at(rel));
      fs.rmSync(at(rel), { force: true });
      fs.writeFileSync(at(`${PROJECT}/work/from.zip`), BYTES);
      const session = makeAssembledSession(home, { answer: "deny" });
      try {
        const moved = await session.call("move_file", { from: at(`${PROJECT}/work/from.zip`), to: at(rel) });
        const verdict = (text: string, asked: number) => `${asked}:${text.includes(DENIED)}`;
        verdicts.push(verdict(copied.text, copied.asked.length));
        expect(verdict(moved, session.asked()), rel).toBe(verdicts.at(-1));
      } finally {
        await session.shellManager.disposeAll();
      }
      fs.rmSync(at(rel), { force: true });
    }
    expect(new Set(verdicts).size).toBeGreaterThan(2);
  });

  it("PB7 임시 구역으로는 묻지 않고 꺼낸다", async () => {
    const zone = path.join(tmp, "zone");
    fs.mkdirSync(zone);
    const { asked } = await copyTo(path.join(zone, "a.zip"), { tempZoneRoots: [zone] });
    expect(asked).toHaveLength(0);
    expect(fs.readFileSync(path.join(zone, "a.zip")).equals(BYTES)).toBe(true);
  });
});
