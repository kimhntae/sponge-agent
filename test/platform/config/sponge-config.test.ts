import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { readFile, stat, writeFile } from "node:fs/promises";
import { patchSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { ConfigCorruptError } from "../../../src/platform/config/config-file.js";
import { createAgentProfile } from "../../../src/platform/config/agent-profiles.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

let dir: string;
let configPath: string;

beforeEach(async () => {
  dir = await makeTempDir("sponge-config");
  configPath = path.join(dir, "sponge.config.json");
});
afterEach(async () => {
  await cleanupDir(dir);
});

const readJson = async (): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(configPath, "utf-8")) as Record<string, unknown>;

describe("patchSpongeConfig — RFC 7396 병합", () => {
  it("P1 agents 아래 한 칸만 패치해도 agents.list 가 남는다", async () => {
    await writeFile(configPath, JSON.stringify({ agents: { list: [{ id: "a" }], defaults: { model: "x" } } }));
    await patchSpongeConfig(configPath, { agents: { defaults: { model: "y" } } });
    expect(await readJson()).toEqual({ agents: { list: [{ id: "a" }], defaults: { model: "y" } } });
  });

  it("P2 null 은 그 키를 파일에서 지운다", async () => {
    await writeFile(configPath, JSON.stringify({ historyLimit: 30, x: 1 }));
    await patchSpongeConfig(configPath, { historyLimit: null });
    const after = await readJson();
    expect("historyLimit" in after).toBe(false);
    expect(after["x"]).toBe(1);
  });

  it.skipIf(process.platform === "win32")("P3 패치 뒤에도 파일은 소유자 전용(0600)이다", async () => {
    await writeFile(configPath, JSON.stringify({ agents: { list: [] } }));
    await patchSpongeConfig(configPath, { agents: { defaults: { model: "y" } } });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it("P4 손상된 파일은 ConfigCorruptError 로 거부하고 바이트를 바꾸지 않는다", async () => {
    const broken = '{"agents": {';
    await writeFile(configPath, broken);
    await expect(patchSpongeConfig(configPath, { a: 1 })).rejects.toBeInstanceOf(ConfigCorruptError);
    expect(await readFile(configPath, "utf-8")).toBe(broken);
  });

  it("P5 에이전트 저장과 agents 하위 패치를 어느 순서로 겹쳐도 둘 다 남는다", async () => {
    const expected = { keep: 1, agents: { defaults: { x: 1 }, list: [{ id: "a" }] } };

    await writeFile(configPath, JSON.stringify({ keep: 1 }));
    await Promise.all([
      patchSpongeConfig(configPath, { agents: { defaults: { x: 1 } } }),
      createAgentProfile(configPath, "a", {}),
    ]);
    expect(await readJson()).toEqual(expected);

    await writeFile(configPath, JSON.stringify({ keep: 1 }));
    await Promise.all([
      createAgentProfile(configPath, "a", {}),
      patchSpongeConfig(configPath, { agents: { defaults: { x: 1 } } }),
    ]);
    expect(await readJson()).toEqual(expected);
  });
});
