/**
 * CLI `/structure` 의 인자 → RPC (명세 WM-04, run 20261014_project-structure-review §5 O2·O3).
 *
 * 파싱은 두 채널이 같은 계약 함수를 쓴다. 읽을 수 없는 인자는 아무 RPC 도 보내지 않는다.
 */
import { describe, expect, it } from "vitest";
import { structureRequest } from "../../../src/entrypoints/cli/structure-command.js";

const KEY = "project:alpha:cli:main";

describe("structureRequest", () => {
  it("O2 다섯 가지가 각각 맞는 메서드와 인자가 된다", () => {
    expect(structureRequest("", KEY)).toEqual({ method: "structure.show", params: { sessionKey: KEY } });
    expect(structureRequest("apply", KEY)).toEqual({ method: "structure.apply", params: { sessionKey: KEY } });
    expect(structureRequest("apply 1,3", KEY)).toEqual({ method: "structure.apply", params: { sessionKey: KEY, numbers: [1, 3] } });
    expect(structureRequest("reject", KEY)).toEqual({ method: "structure.reject", params: { sessionKey: KEY } });
    expect(structureRequest("undo", KEY)).toEqual({ method: "structure.undo", params: { sessionKey: KEY } });
  });

  it.each(["apply abc", "nope", "apply 0", "apply 1,,2", "apply all", "undo now"])(
    "O3 %s 는 RPC 를 보내지 않는다",
    (args) => {
      expect(structureRequest(args, KEY)).toEqual({ method: undefined });
    },
  );
});
