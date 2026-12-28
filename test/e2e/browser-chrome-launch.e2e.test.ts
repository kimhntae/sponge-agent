/**
 * 실제 Chrome 이 줄인 환경과 `/` 작업 폴더에서 뜬다 (T-2315 E1). Chrome 이 없는 기계에서는 건너뛴다.
 *
 * 창을 띄우지 않으려고 headless 로, 사용자의 Chrome 과 섞이지 않게 임시 프로필로 띄운다. 제품은 창이 있는 Chrome 을 띄운다 —
 * 창이 보이는지는 여기서 보지 않는다.
 */
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { chromeHostInput, locateChrome } from "../../src/platform/browser/chrome-locate.js";
import { discoverChrome, launchChrome } from "../../src/platform/browser/fleet-node.js";
import { eventually } from "../helpers/process-liveness.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";

const chrome = locateChrome(chromeHostInput({ platform: process.platform, homeDir: homedir(), env: process.env }));

it.skipIf(!chrome.ok)("E1 실제 Chrome 이 떠서 조종 포트로 답한다", async () => {
  if (!chrome.ok) return;
  const profile = makeTempDir("chrome-launch-");
  const child = launchChrome(chrome.chromePath, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--use-mock-keychain",
    "--password-store=basic",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "about:blank",
  ]);
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    const read = (): string => (fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8") : "");
    expect(await eventually(() => /^\d+\n/.test(read()), 30_000)).toBe(true);
    const port = Number(read().split("\n")[0]);
    expect(await discoverChrome(port)).toMatch(new RegExp(`^ws://127\\.0\\.0\\.1:${String(port)}/`));
  } finally {
    child.kill();
    await child.exited;
    cleanupDir(profile);
  }
});
