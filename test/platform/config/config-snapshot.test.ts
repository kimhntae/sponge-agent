/**
 * T-1238 — Gateway 기동이 한 번 읽는 설정 스냅샷(`readConfigSnapshot`)과 손상 안내 한 문장(`startRefused`).
 * 스냅샷의 상태 판정은 `readConfigFile` 과 갈리면 안 된다 — 같은 파일에 둘을 불러 대조한다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { corruptConfigNotice, readConfigFile, readConfigSnapshot } from "../../../src/platform/config/config-file.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const HANGUL = /[가-힣]/;

describe("readConfigSnapshot — readConfigFile 과 같은 판정", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("sponge-config-snapshot-");
  });
  afterEach(() => cleanupDir(dir));

  const write = (name: string, text: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, "utf-8");
    return file;
  };

  it("CS-01 여섯 입력에서 상태·사유가 readConfigFile 과 같고 raw 는 ok 일 때만 내용", async () => {
    const folder = path.join(dir, "is-a-folder");
    fs.mkdirSync(folder);
    const cases: [string, "ok" | "missing" | "corrupt"][] = [
      [write("ok.json", '{"a":1}'), "ok"],
      [path.join(dir, "none.json"), "missing"],
      [write("syntax.json", "{"), "corrupt"],
      [write("array.json", "[]"), "corrupt"],
      [write("null.json", "null"), "corrupt"],
      [write("number.json", "3"), "corrupt"],
      [folder, "corrupt"],
    ];
    for (const [file, expected] of cases) {
      const snapshot = await readConfigSnapshot(file);
      const read = await readConfigFile(file);
      expect(snapshot.status, file).toBe(expected);
      expect(read.kind, file).toBe(expected);
      if (snapshot.status === "ok" && read.kind === "ok") expect(snapshot.raw).toEqual(read.config);
      else expect(snapshot.raw, file).toEqual({});
      if (snapshot.status === "corrupt" && read.kind === "corrupt") expect(snapshot.reason).toEqual(read.reason);
    }
  });

  it("CS-02 손상 스냅샷에는 파일 내용(키)이 실리지 않는다", async () => {
    const snapshot = await readConfigSnapshot(write("leak.json", '{"apiKey":"TESTSECRET",'));
    expect(snapshot.status).toBe("corrupt");
    expect(JSON.stringify(snapshot)).not.toContain("TESTSECRET");
  });
});

describe("손상 안내 — 무시가 아니라 시작 거부를 말한다", () => {
  it("CS-10 두 카탈로그에 startRefused 가 있고 ignored 는 없다", () => {
    for (const locale of ["ko", "en"] as const) {
      const configFile = CATALOGS[locale].configFile as Record<string, unknown>;
      expect(typeof configFile["startRefused"], locale).toBe("string");
      expect(configFile["ignored"], locale).toBeUndefined();
    }
  });

  it("CS-11 corruptConfigNotice 는 경로와 `sponge gateway start` 를 말하고 무시·restart 는 말하지 않는다", async () => {
    const dir = makeTempDir("sponge-config-notice-");
    try {
      const file = path.join(dir, "sponge.config.json");
      fs.writeFileSync(file, "{", "utf-8");
      const ko = await corruptConfigNotice(file, { locale: "ko" });
      expect(ko).toContain(file);
      expect(ko).toContain("시작되지 않습니다");
      expect(ko).toContain("`sponge gateway start`");
      expect(ko).not.toContain("무시");
      const en = await corruptConfigNotice(file, { locale: "en" });
      expect(en).toContain(file);
      expect(en).toContain("sponge gateway start");
      expect(HANGUL.test(en ?? "")).toBe(false);
      expect(en).not.toContain("ignored");
      expect(en).not.toContain("restart");
    } finally {
      cleanupDir(dir);
    }
  });
});
