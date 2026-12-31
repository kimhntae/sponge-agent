/** T-2398 — 받은 파일 저장소: 이름, 겹침, 권한, 실패, 프로젝트 경계. 진짜 폴더에서 본다. */
import { receivedFileId } from "../../../src/platform/received-files/received-file-id.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { FileReceivedFileStore } from "../../../src/platform/received-files/received-file-store.js";

const A = normalizeStoreSessionKey("project:a:main");
const B = normalizeStoreSessionKey("project:b:main");
const DAY = "2026-12-28";

let dir: string;
let store: FileReceivedFileStore;
const folder = (project = "a"): string => path.join(dataLayout(dir).projectState(project).receivedFilesDir, DAY);
const save = (name: string, text: string, key = A) => store.save(key, { name, bytes: Buffer.from(text) });
const read = (name: string, project = "a") => fs.readFileSync(path.join(folder(project), name), "utf8");
const everyFile = () => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.join(e.parentPath, e.name));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "received-files-"));
  store = new FileReceivedFileStore({ layout: dataLayout(dir), now: () => new Date("2026-12-28T23:59:59.999Z") });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("받은 파일 저장소 (T-2398)", () => {
  it("S1 UTC 날짜 폴더에 그 이름과 바이트로 남는다", async () => {
    expect(await save("12월 정산.pdf", "본문")).toEqual({ day: DAY, name: "12월 정산.pdf" });
    expect(read("12월 정산.pdf")).toBe("본문");
  });

  it("S2 같은 날 같은 이름에는 번호가 붙고 앞의 것은 그대로다", async () => {
    const names = [];
    for (const text of ["하나", "둘", "셋"]) names.push((await save("report.pdf", text)).name);
    expect(names).toEqual(["report.pdf", "report-2.pdf", "report-3.pdf"]);
    expect(names.map((name) => read(name))).toEqual(["하나", "둘", "셋"]);
  });

  it("S3 한꺼번에 와도 서로 덮어쓰지 않는다", async () => {
    const texts = ["1", "2", "3", "4", "5"];
    const names = (await Promise.all(texts.map((text) => save("report.pdf", text)))).map((s) => s.name);
    expect(new Set(names).size).toBe(5);
    expect(names.map((name) => read(name))).toEqual(texts);
  });

  it("S4 폴더는 0700, 파일은 0600", async () => {
    await save("a.txt", "x");
    const mode = (file: string): number => fs.statSync(file).mode & 0o777;
    expect([mode(path.dirname(folder())), mode(folder()), mode(path.join(folder(), "a.txt"))]).toEqual([0o700, 0o700, 0o600]);
  });

  it("S5 거르지 않은 이름을 넘겨도 날짜 폴더 밖에 쓰지 않는다", async () => {
    for (const name of ["../../x", path.join(dir, "y"), "..", "a/b"]) await save(name, "x");
    const files = everyFile();
    expect(files).toHaveLength(4);
    for (const file of files) expect(path.dirname(file)).toBe(folder());
  });

  it("S6 쓰다 실패하면 자기 파일을 치우고, 이미 있던 파일은 지우지 않는다", async () => {
    await save("report.pdf", "먼저 온 것");
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "writeFile").mockImplementation(async () => {
        await handle.write("반쪽");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
      return handle;
    });
    await expect(save("report.pdf", "나중 것")).rejects.toMatchObject({ code: "ENOSPC" });
    expect(everyFile()).toEqual([path.join(folder(), "report.pdf")]);
    expect(read("report.pdf")).toBe("먼저 온 것");

    vi.mocked(fsp.open).mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    await expect(save("report.pdf", "또")).rejects.toMatchObject({ code: "EACCES" });
    expect(read("report.pdf")).toBe("먼저 온 것");
  });

  it("S7 프로젝트마다 자기 상태 폴더에만 남는다", async () => {
    await save("x.txt", "a 것");
    await save("x.txt", "b 것", B);
    expect([read("x.txt", "a"), read("x.txt", "b")]).toEqual(["a 것", "b 것"]);
    expect(everyFile()).toHaveLength(2);
  });

  it("S8 같은 이름의 링크를 따라가 쓰지 않는다", async () => {
    const outside = path.join(dir, "outside.txt");
    fs.writeFileSync(outside, "바깥");
    fs.mkdirSync(folder(), { recursive: true });
    fs.symlinkSync(outside, path.join(folder(), "x.txt"));
    fs.symlinkSync(path.join(dir, "not-there"), path.join(folder(), "y.txt"));
    expect(await save("x.txt", "새것")).toEqual({ day: DAY, name: "x-2.txt" });
    expect(await save("y.txt", "새것")).toEqual({ day: DAY, name: "y-2.txt" });
    expect(fs.readFileSync(outside, "utf8")).toBe("바깥");
    expect(fs.existsSync(path.join(dir, "not-there"))).toBe(false);
  });

  it("T-2410 S1·S2 저장이 준 자리로 자기 바이트를 읽고, 다른 프로젝트에서는 읽지 못한다", async () => {
    const first = await save("보고서.pdf", "하나");
    const second = await save("보고서.pdf", "둘");
    expect([first, second]).toEqual([{ day: DAY, name: "보고서.pdf" }, { day: DAY, name: "보고서-2.pdf" }]);
    expect(Buffer.from((await store.read(A, first))!).toString()).toBe("하나");
    expect(Buffer.from((await store.read(A, second))!).toString()).toBe("둘");
    expect(await store.read(B, first)).toBeUndefined();
  });

  it.each(["..", "2026-12-28/..", `../${DAY}`, "", "2026-1-1", "/"])("T-2410 S3 날짜 자리가 %j 이면 열지 않는다", async (day) => {
    await save("x.txt", "안");
    const root = path.dirname(folder());
    for (const place of [root, path.dirname(root), path.join(path.dirname(root), DAY), path.join(root, "2026-1-1")]) {
      fs.mkdirSync(place, { recursive: true });
      fs.writeFileSync(path.join(place, "x.txt"), "바깥");
    }
    expect(await store.read(A, { day, name: "x.txt" })).toBeUndefined();
  });

  it.each(["../x.txt", "sub/b.pdf", "/etc/passwd", ".env", "..", "", "x\0.txt"])("T-2410 S4 이름이 %j 이면 열지 않는다", async (name) => {
    await save("x.txt", "안");
    fs.mkdirSync(path.join(folder(), "sub"));
    for (const place of [path.join(folder(), "..", "x.txt"), path.join(folder(), "sub", "b.pdf"), path.join(folder(), ".env")]) fs.writeFileSync(place, "바깥");
    expect(await store.read(A, { day: DAY, name })).toBeUndefined();
  });

  it("T-2410 S6 지워진 파일과 없는 날짜는 없다고 답한다", async () => {
    const ref = await save("x.txt", "안");
    expect(await store.read(A, { day: "2026-12-01", name: "x.txt" })).toBeUndefined();
    fs.rmSync(path.join(folder(), "x.txt"));
    expect(await store.read(A, ref)).toBeUndefined();
  });

  it("T-2410 S5 링크인 파일과 링크인 날짜 폴더, 파일이 아닌 것은 따라가지 않는다", async () => {
    await save("x.txt", "안");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "s.txt"), "바깥");
    fs.symlinkSync(path.join(outside, "s.txt"), path.join(folder(), "link.txt"));
    fs.symlinkSync(outside, path.join(path.dirname(folder()), "2026-12-27"));
    fs.mkdirSync(path.join(folder(), "sub"));
    expect(await store.read(A, { day: DAY, name: "link.txt" })).toBeUndefined();
    expect(await store.read(A, { day: "2026-12-27", name: "s.txt" })).toBeUndefined();
    expect(await store.read(A, { day: DAY, name: "sub" })).toBeUndefined();
  });
});

describe("받은 파일 찾기 (T-2409)", () => {
  const link = (target: string, at: string) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at);
  };

  it("ST1 저장한 자리의 id 로 찾고, id 에 이름이 없으며, 다시 만든 저장소에서도 같다", async () => {
    const ref = await save("report.pdf", "본문");
    const id = receivedFileId(ref);
    expect(id).toMatch(/^2026-12-28-[0-9a-f]{16}$/);
    const found = { ...ref, size: Buffer.byteLength("본문") };
    expect(await store.find(A, id)).toEqual(found);
    expect(await new FileReceivedFileStore({ layout: dataLayout(dir) }).find(A, id)).toEqual(found);
    expect(await store.find(B, id)).toBeUndefined();
  });

  it("ST2 같은 날 같은 이름 둘과 다른 날 같은 이름은 id 가 다르고 각자의 바이트가 나온다", async () => {
    const later = new FileReceivedFileStore({ layout: dataLayout(dir), now: () => new Date("2026-12-29T00:00:00.000Z") });
    const refs = [await save("a.txt", "하나"), await save("a.txt", "둘"), await later.save(A, { name: "a.txt", bytes: Buffer.from("셋") })];
    const ids = refs.map(receivedFileId);
    expect(new Set(ids).size).toBe(3);
    const texts = await Promise.all(ids.map(async (id) => Buffer.from((await store.read(A, (await store.find(A, id))!))!).toString()));
    expect(texts).toEqual(["하나", "둘", "셋"]);
  });

  it("ST3 한글(NFC·NFD)과 공백·따옴표가 든 이름도 찾는다", async () => {
    for (const name of ["정산".normalize("NFC") + ".pdf", "보고".normalize("NFD") + ".pdf", "a 'b' \"c\".txt"]) {
      const ref = await save(name, "x");
      expect(await store.find(A, receivedFileId(ref)), name).toEqual({ ...ref, size: 1 });
    }
  });

  it("ST4 만들 수 없는 모양의 id 는 폴더를 읽지 않고 없다고 한다", async () => {
    const id = receivedFileId(await save("a.txt", "x"));
    const readdir = vi.spyOn(fsp, "readdir");
    const hash = id.slice(11);
    for (const bad of ["../x", "", id.slice(0, -1), `${id}0`, `${DAY}-${hash.toUpperCase().replace(/^./, "A")}`, `../${id}`, `${id}/..`, `${id}\0`, "/etc/passwd", `${id}\n`]) {
      expect(await store.find(A, bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(readdir).not.toHaveBeenCalled();
    expect(await store.find(A, `2026-13-45-${hash}`)).toBeUndefined();
  });

  it("ST5 링크와 폴더는, 날짜 폴더 자체가 링크일 때도, 찾지 않는다", async () => {
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "바깥");
    link(path.join(outside, "secret.txt"), path.join(folder(), "l.txt"));
    fs.mkdirSync(path.join(folder(), "sub"));
    link(outside, path.join(folder(), "..", "2026-12-27"));
    for (const ref of [{ day: DAY, name: "l.txt" }, { day: DAY, name: "sub" }, { day: "2026-12-27", name: "secret.txt" }]) {
      expect(await store.find(A, receivedFileId(ref)), ref.name).toBeUndefined();
    }
  });

  it("ST6 지워진 것은 없다고, 못 읽은 것은 오류로 답한다", async () => {
    const id = receivedFileId(await save("a.txt", "x"));
    vi.spyOn(fsp, "readdir").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    await expect(store.find(A, id)).rejects.toMatchObject({ code: "EACCES" });
    fs.rmSync(path.join(folder(), "a.txt"));
    expect(await store.find(A, id)).toBeUndefined();
    fs.rmSync(folder(), { recursive: true });
    expect(await store.find(A, id)).toBeUndefined();
  });
});
