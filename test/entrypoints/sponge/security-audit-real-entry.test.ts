/**
 * `sponge security audit` through the real entry point, with a throwaway data folder and home.
 * Kept apart from `security-audit-command.test.ts`: that file names source modules it replaces, and a file read next to
 * such a path is taken for reading the source tree.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { makeTempDirAsync, cleanupDirAsync } from "../../helpers/temp-dir.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

describe("security audit 실제 진입점 (T-2330)", () => {
  let dir: string;
  let config: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-audit-entry-");
    config = path.join(dir, "config", "sponge.config.json");
    await fs.chmod(dir, 0o700);
    await fs.mkdir(path.dirname(config), { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(dir, "state"), { recursive: true, mode: 0o700 });
  });
  afterEach(async () => {
    await cleanupDirAsync(dir);
  });

  const save = (value: unknown): Promise<void> => fs.writeFile(config, JSON.stringify(value), { mode: 0o600 });

  // T-2330 — the real command names the provider of the field the key is in.
  it("WG-15 실제 진입점 — deepseek 칸의 sk- 키를 DeepSeek 키로 부르고 setup 으로 옮기라고 한다", async () => {
    const key = ["sk", "aB3dE5fG7h".repeat(4).slice(0, 32)].join("-");
    await save({ language: "en", providers: { deepseek: { apiKey: key } } });
    const env: NodeJS.ProcessEnv = { ...process.env, SPONGE_DATA_DIR: dir, HOME: dir, SPONGE_HOST: "127.0.0.1" };
    delete env["SPONGE_GATEWAY_TOKEN"];
    const audit = (...flags: string[]): string => {
      const args = [path.join(REPO_ROOT, "bin", "sponge.js"), "security", "audit", ...flags];
      const result = spawnSync(process.execPath, args, { env, encoding: "utf-8", timeout: 60_000 });
      const all = result.stdout + result.stderr;
      // A boolean first: a failure message must not print the key.
      expect(all.includes(key)).toBe(false);
      expect(result.status, all).toBe(0);
      expect(result.stdout).toContain("(deepseek_api_key)");
      expect(all).not.toMatch(/openai/i);
      return result.stdout;
    };
    const before = { text: await fs.readFile(config, "utf-8"), mode: (await fs.stat(config)).mode };
    const advice = "Running `sponge setup` again moves provider, Telegram and search keys to the secret store";
    const plain = audit();
    const withFix = audit("--how-to-fix");
    const report = JSON.parse(audit("--json")) as { findings: Array<{ checkId: string; remediation?: string }> };
    const secrets = report.findings.filter((f) => f.checkId === "config.plain-secret");
    expect(secrets).toHaveLength(1);
    expect(plain).not.toContain(advice);
    expect(withFix).toContain(advice);
    expect(secrets[0]!.remediation).toContain(advice);
    expect(withFix).not.toContain("DEEPSEEK_API_KEY");
    const unchanged = (await fs.readFile(config, "utf-8")) === before.text;
    expect(unchanged).toBe(true);
    expect((await fs.stat(config)).mode).toBe(before.mode);
  }, 120_000);
});
