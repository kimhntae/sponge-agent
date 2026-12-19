import { describe, expect, it } from "vitest";
import { macProtectedFolderOf } from "../../../src/core/daemon/protected-folder.js";

const HOME = "/Users/u";
const OUTSIDE = ["/usr/local/bin/node", "/opt/sponge/loader.mjs", "/opt/sponge/gateway.ts", "/Users/u/.sponge"];

describe("macProtectedFolderOf — 서비스가 macOS 보호 폴더에서 도는가", () => {
  it.each(["Documents", "Desktop", "Downloads"])("C1 경로 하나가 ~/%s 아래면 그 폴더를 돌려준다", (name) => {
    for (let index = 0; index < OUTSIDE.length; index += 1) {
      const paths = [...OUTSIDE];
      paths[index] = `${HOME}/${name}/sponge/x`;
      expect(macProtectedFolderOf(paths, HOME)).toBe(`${HOME}/${name}`);
    }
  });

  it("C2 넷 다 보호 폴더 밖이면 없음이다", () => {
    expect(macProtectedFolderOf(OUTSIDE, HOME)).toBeUndefined();
    expect(macProtectedFolderOf([], HOME)).toBeUndefined();
  });

  it("C3 형제 이름은 보호 폴더가 아니다", () => {
    expect(macProtectedFolderOf([`${HOME}/Documents-old/sponge`, `${HOME}/Desktops/x`, `${HOME}/DownloadsX`], HOME)).toBeUndefined();
  });

  it("C4 홈 밖의 같은 이름은 보호 폴더가 아니다", () => {
    expect(macProtectedFolderOf(["/tmp/Documents/sponge", "/Users/other/Desktop/x"], HOME)).toBeUndefined();
  });

  it("C5 폴더 자체와 끝의 슬래시도 안으로 본다", () => {
    expect(macProtectedFolderOf([`${HOME}/Documents`], HOME)).toBe(`${HOME}/Documents`);
    expect(macProtectedFolderOf([`${HOME}/Downloads/`], HOME)).toBe(`${HOME}/Downloads`);
    expect(macProtectedFolderOf([`${HOME}/Desktop/a`], `${HOME}/`)).toBe(`${HOME}/Desktop`);
  });

  it("C6 `..` 로 빠져나간 경로는 실제 위치로 판정한다", () => {
    expect(macProtectedFolderOf([`${HOME}/Documents/../sponge`], HOME)).toBeUndefined();
    expect(macProtectedFolderOf([`${HOME}/x/../Documents/sponge`], HOME)).toBe(`${HOME}/Documents`);
  });

  it("C7 여러 폴더에 걸리면 입력 순서와 무관하게 같은 폴더를 돌려준다", () => {
    const a = [`${HOME}/Downloads/a`, `${HOME}/Documents/b`];
    expect(macProtectedFolderOf(a, HOME)).toBe(`${HOME}/Documents`);
    expect(macProtectedFolderOf([...a].reverse(), HOME)).toBe(`${HOME}/Documents`);
  });
});
