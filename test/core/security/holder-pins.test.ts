/** 커널이 고정할 폴더 목록 (T-2065, run 20261215_deny-write-ancestors §5 C11). */
import { describe, expect, it } from "vitest";
import { foldersToPin } from "../../../src/core/security/holder-pins.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const GUIDE = "/u/p/app/docs";
const bypass = (denyWrite: readonly string[] = []) => ({ denyWrite, denyWriteSegments: [] });

describe("foldersToPin", () => {
  it("PM-21 PM-22 C11 일반 세션은 쓰기 뿌리 안의 상위 폴더만 — 뿌리가 품은 것이 없으면 비어 있다", () => {
    const pins = (writePaths: string[]) => foldersToPin(makeSandboxSpec({ writePaths, denyWritePaths: [GUIDE] }));
    expect(pins(["/u/p"])).toEqual(["/u/p", "/u/p/app"]);
    expect(pins(["/u/p/app"])).toEqual(["/u/p/app"]);
    expect(pins(["/u/p/app2", "/u/p/app/other", GUIDE])).toEqual([]);
  });

  it("C11 이미 고정된 폴더(denyUnlinkPaths·denyUnlinkRoots 와 그 직계)는 빠진다", () => {
    const spec = makeSandboxSpec({
      writePaths: ["/u"],
      denyWritePaths: [GUIDE],
      denyUnlinkPaths: ["/u/p/app"],
      denyUnlinkRoots: ["/", "/u"],
    });
    expect(foldersToPin(spec)).toEqual([]);
  });

  it("PM-14 C11 bypass 는 쓰기 뿌리와 무관하게 쓰기 금지·봉인의 상위 폴더 전부", () => {
    const spec = makeSandboxSpec({ denyWritePaths: [GUIDE], denyReadPaths: ["/v/x/secret"], broadWrite: bypass() });
    expect(foldersToPin(spec)).toEqual(["/u", "/u/p", "/u/p/app", "/v", "/v/x"]);
  });

  it("C11·C12 bypass 에서도 봉인 안의 폴더는 이미 쓸 수 없어 고정하지 않는다 — 봉인 안의 쓰기 뿌리는 고정한다", () => {
    const spec = (writePaths: string[]) =>
      makeSandboxSpec({ writePaths, denyWritePaths: ["/u/d/shared/x"], denyReadPaths: ["/u/d"], denyUnlinkRoots: ["/", "/u"], broadWrite: bypass() });
    expect(foldersToPin(spec([]))).toEqual([]);
    expect(foldersToPin(spec(["/u/d/shared"]))).toEqual(["/u/d/shared"]);
  });

  it("PM-07 PM-14 C21·C22 지속성 폴더의 상위는 승인된 쓰기 경로 안이면 빠지고, 쓰기 금지의 상위는 남는다", () => {
    const persistence = "/u/s/systemd/user";
    const spec = (writePaths: string[], denyWritePaths: string[] = []) =>
      makeSandboxSpec({ writePaths, denyWritePaths, denyUnlinkRoots: ["/", "/u"], broadWrite: bypass([persistence]) });
    expect(foldersToPin(spec(["/w"]))).toEqual(["/u/s/systemd"]);
    expect(foldersToPin(spec(["/u/s"]))).toEqual([]);
    expect(foldersToPin(spec(["/u/s"], ["/u/s/systemd/skills/w"]))).toEqual(["/u/s/systemd", "/u/s/systemd/skills"]);
  });
});
