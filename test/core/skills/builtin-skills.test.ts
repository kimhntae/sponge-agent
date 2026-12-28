import { describe, expect, it } from "vitest";
import { turnOffCaution } from "../../../src/core/skills/builtin-skills.js";

describe("turnOffCaution", () => {
  it("T-2233 K4 web-access 를 끌 때만 경고가 있다", () => {
    expect(turnOffCaution("web-access")).toBe("web_access");
    for (const name of ["weather", "github", "", "constructor"]) expect(turnOffCaution(name)).toBeUndefined();
  });
});
