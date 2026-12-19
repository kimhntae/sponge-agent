import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { updateConfig } from "../../../src/platform/config/config-file.js";
import { patchSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { saveDefaultModel } from "../../../src/platform/config/model-config.js";

describe("updateConfig — 한 줄로 서서 원자적으로 쓴다 (T-1207)", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-update-"));
    file = path.join(dir, "sponge.config.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("겹친 쓰기(patch·saveDefaultModel·updateConfig)가 모두 반영된다", async () => {
    fs.writeFileSync(file, JSON.stringify({ keep: 1 }), "utf-8");
    await Promise.all([
      patchSpongeConfig(file, { a: 1 }),
      saveDefaultModel(file, "p1"),
      updateConfig(file, (c) => ({ ...c, b: 2 })),
    ]);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ keep: 1, a: 1, defaultModel: "p1", b: 2 });
  });

  it("쓴 파일의 mode 는 0o600 이다 — 느슨했던 기존 파일도", async () => {
    fs.writeFileSync(file, "{}", "utf-8");
    fs.chmodSync(file, 0o644);
    await updateConfig(file, (c) => ({ ...c, k: "v" }));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("앞 쓰기가 실패해도 뒤 쓰기는 이어서 처리된다", async () => {
    const results = await Promise.allSettled([
      updateConfig(file, () => {
        throw new Error("boom");
      }),
      updateConfig(file, (c) => ({ ...c, ok: true })),
    ]);
    expect(results[0]?.status).toBe("rejected");
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ ok: true });
  });

  it("C1 새 객체를 돌려주면 저장하고 그 설정을 돌려준다 (T-1270)", async () => {
    fs.writeFileSync(file, JSON.stringify({ a: 1 }), "utf-8");
    const saved = await updateConfig(file, (c) => ({ ...c, b: 2 }));
    expect(saved).toEqual({ a: 1, b: 2 });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ a: 1, b: 2 });
  });

  it("C2 파일이 없을 때 받은 객체를 그대로 돌려주면 파일을 만들지 않는다 (T-1270)", async () => {
    const saved = await updateConfig(file, (c) => c);
    expect(saved).toEqual({});
    expect(fs.existsSync(file)).toBe(false);
  });

  it("C3 받은 객체를 그대로 돌려주면 쓰지 않는다 — 바이트·mtime·mode 그대로 (T-1270)", async () => {
    const raw = JSON.stringify({ a: 1 });
    fs.writeFileSync(file, raw, "utf-8");
    fs.chmodSync(file, 0o644);
    const before = fs.statSync(file).mtimeMs;
    const saved = await updateConfig(file, (c) => c);
    expect(saved).toEqual({ a: 1 });
    expect(fs.readFileSync(file, "utf-8")).toBe(raw);
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
  });

  it("임시 파일이 남지 않는다", async () => {
    await updateConfig(file, () => ({ a: 1 }));
    expect(fs.readdirSync(dir)).toEqual(["sponge.config.json"]);
  });
});
