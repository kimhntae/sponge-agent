/** T-555 D7 — 설정 파일의 단일 키 리더: 모양이 틀리면 undefined 로 기본값에 맡긴다. */
import { readDisabledSkillNames } from "../../../src/contracts/config/config-readers.js";
import { describe, expect, it } from "vitest";
import { readDefaultModel, readHistoryLimit, readMaintenanceModel, readTelegramChannelConfig } from "../../../src/contracts/config/config-readers.js";

describe("readDefaultModel (T-1536)", () => {
  it("RD-1 문자열이면 그대로", () => {
    expect(readDefaultModel({ defaultModel: "anthropic/claude-sonnet-5" })).toBe("anthropic/claude-sonnet-5");
  });

  it("RD-2·RD-3 문자열이 아니거나 없으면 undefined", () => {
    for (const config of [{ defaultModel: 42 }, { defaultModel: null }, {}]) {
      expect(readDefaultModel(config), JSON.stringify(config)).toBeUndefined();
    }
  });
});

describe("readMaintenanceModel", () => {
  it("T555-D7-01 비지 않은 문자열이면 그 값", () => {
    expect(readMaintenanceModel({ projects: { maintenanceModel: "x/y" } })).toBe("x/y");
  });

  it("T555-D7-02 숫자·빈 문자열·projects 없음·projects 가 문자열이면 undefined", () => {
    for (const config of [
      { projects: { maintenanceModel: 42 } },
      { projects: { maintenanceModel: "" } },
      {},
      { projects: "x" },
    ]) {
      expect(readMaintenanceModel(config), JSON.stringify(config)).toBeUndefined();
    }
  });
});

describe("readTelegramChannelConfig", () => {
  it("T555-D7-03 객체면 그 객체", () => {
    const telegram = { ownerId: 1, inlineButtons: "on", allowedChatIds: [1] };
    expect(readTelegramChannelConfig({ channels: { telegram } })).toEqual(telegram);
  });

  it("T555-D7-04 channels 없음·telegram 이 문자열·배열·null 이면 undefined", () => {
    for (const config of [{}, { channels: { telegram: "x" } }, { channels: { telegram: [] } }, { channels: { telegram: null } }]) {
      expect(readTelegramChannelConfig(config), JSON.stringify(config)).toBeUndefined();
    }
  });
});

describe("readHistoryLimit (T-1238)", () => {
  it("CS-08 키 없음은 unset, 양의 정수만 ok, 나머지는 invalid", () => {
    expect(readHistoryLimit({})).toEqual({ kind: "unset" });
    expect(readHistoryLimit({ historyLimit: 30 })).toEqual({ kind: "ok", value: 30 });
    expect(readHistoryLimit({ historyLimit: 1 })).toEqual({ kind: "ok", value: 1 });
    for (const value of ["30", 0, -1, 2.5, Infinity, NaN, null, true]) {
      expect(readHistoryLimit({ historyLimit: value }), String(value)).toEqual({ kind: "invalid" });
    }
  });
});

describe("readDisabledSkillNames (T-2233)", () => {
  it("T-2233 C1 없으면 unset, 배열이면 그 이름들", () => {
    expect(readDisabledSkillNames({})).toEqual({ kind: "unset" });
    expect(readDisabledSkillNames({ skills: {} })).toEqual({ kind: "unset" });
    expect(readDisabledSkillNames({ skills: { disabled: ["a"] } })).toEqual({ kind: "ok", names: ["a"] });
    expect(readDisabledSkillNames({ skills: { disabled: [] } })).toEqual({ kind: "ok", names: [] });
  });

  it("T-2233 C2 모양이 틀리면 invalid — 섞인 배열은 쓸 이름을 주고, 배열이 아니면 '빈 목록'과 구분된다", () => {
    expect(readDisabledSkillNames({ skills: { disabled: ["a", 7, null] } })).toEqual({ kind: "invalid", names: ["a"] });
    for (const config of [{ skills: { disabled: "a" } }, { skills: "x" }]) {
      const read = readDisabledSkillNames(config);
      expect(read.kind).toBe("invalid");
      expect("names" in read && read.names !== undefined).toBe(false);
    }
  });
});
