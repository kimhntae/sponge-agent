/** T-2229 — 턴 사진 보관소: 바이트 왕복, 권한, 프로젝트 경계, 조작된 id. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { FileTurnPictureStore } from "../../../src/platform/pictures/turn-picture-store.js";

const A = normalizeStoreSessionKey("project:a:main");
const B = normalizeStoreSessionKey("project:b:main");
const JPEG = { mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 1, 2]).toString("base64") } as const;
const PNG = { mimeType: "image/png", data: Buffer.from([0x89, 0x50, 3]).toString("base64") } as const;

let dir: string;
let store: FileTurnPictureStore;
const folder = (): string => dataLayout(dir).projectState("a").turnPicturesDir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-pictures-"));
  store = new FileTurnPictureStore({ layout: dataLayout(dir), now: () => new Date("2026-12-24T03:04:05.678Z") });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("T-2229 턴 사진 보관소", () => {
  it("S1 저장한 바이트와 형식이 그대로 읽히고 id 는 날짜/시각-난수 다", async () => {
    for (const [picture, extension] of [[JPEG, "jpg"], [PNG, "png"]] as const) {
      const ref = await store.save(A, picture);
      expect(ref.id).toMatch(new RegExp(`^2026-12-24/03-04-05-678-[0-9a-f]{8}\\.${extension}$`));
      expect(await store.read(A, ref)).toEqual(picture);
    }
  });

  it("S2 폴더 밖을 가리키는 id 는 그 파일이 있어도 읽지 않는다", async () => {
    await store.save(A, JPEG);
    fs.writeFileSync(path.join(folder(), "x.jpg"), "비밀");
    fs.writeFileSync(path.join(folder(), "..", "x.jpg"), "비밀");
    for (const id of ["x.jpg", "../x.jpg", "2026-12-24/../x.jpg", "2026-12-24/../../x.jpg", path.join(folder(), "x.jpg")]) {
      expect(await store.read(A, { id })).toBeUndefined();
    }
  });

  it("S3 파일은 0600, 폴더는 0700", async () => {
    const { id } = await store.save(A, JPEG);
    const mode = (file: string): number => fs.statSync(file).mode & 0o777;
    expect(mode(path.join(folder(), id))).toBe(0o600);
    expect(mode(folder())).toBe(0o700);
    expect(mode(path.join(folder(), "2026-12-24"))).toBe(0o700);
  });

  it("S4·S5 다른 프로젝트의 것과 지워진 것은 undefined", async () => {
    const ref = await store.save(A, JPEG);
    expect(await store.read(B, ref)).toBeUndefined();
    fs.rmSync(path.join(folder(), ref.id));
    expect(await store.read(A, ref)).toBeUndefined();
  });

  it("S6 같은 밀리초의 두 장은 id 가 다르고 둘 다 읽힌다", async () => {
    const [one, two] = await Promise.all([store.save(A, JPEG), store.save(A, PNG)]);
    expect(one!.id).not.toBe(two!.id);
    expect(await store.read(A, one!)).toEqual(JPEG);
    expect(await store.read(A, two!)).toEqual(PNG);
  });
});
