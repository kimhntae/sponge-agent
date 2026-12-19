import { describe, expect, it } from "vitest";
import { exitOnInvalidToolPolicy } from "../../../src/entrypoints/gateway/exit-on-invalid-tool-policy.js";
import { ToolPolicyValidationError } from "../../../src/platform/config/tool-policy-config.js";

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function fakeIo() {
  const written: string[] = [];
  return {
    written,
    io: {
      write: (text: string) => void written.push(text),
      exit: (code: number): never => {
        throw new ExitCalled(code);
      },
    },
  };
}

describe("exitOnInvalidToolPolicy — 잘못된 도구 정책 설정의 기동 실패", () => {
  it("T1 ToolPolicyValidationError → `[error] <사유>` 한 줄을 쓰고 설정 오류 종료 코드 78", () => {
    const { written, io } = fakeIo();
    const err = new ToolPolicyValidationError("tool-policy.yaml schema validation failed at /x:\n  /rules/0/effect: bad");

    expect(() => exitOnInvalidToolPolicy(err, io)).toThrow(new ExitCalled(78));
    expect(written).toEqual(["[error] tool-policy.yaml schema validation failed at /x:\n  /rules/0/effect: bad\n"]);
  });

  it("T-1817 ET1 exit 가 돌아오는 대역이면 쓰고·종료를 부른 뒤 원래 오류를 다시 던진다 — 조립이 계속 돌지 않는다", () => {
    const written: string[] = [];
    const exits: number[] = [];
    const err = new ToolPolicyValidationError("tool-policy.yaml: bad rule");

    expect(() =>
      exitOnInvalidToolPolicy(err, { write: (text) => void written.push(text), exit: (code) => void exits.push(code) }),
    ).toThrow(err);
    expect(exits).toEqual([78]);
    expect(written).toEqual(["[error] tool-policy.yaml: bad rule\n"]);
  });

  it("T2 그 밖의 오류는 삼키지 않고 그대로 던진다 — 쓰지도 종료하지도 않는다", () => {
    const { written, io } = fakeIo();
    const err = new Error("disk on fire");

    expect(() => exitOnInvalidToolPolicy(err, io)).toThrow(err);
    expect(written).toEqual([]);
  });
});
