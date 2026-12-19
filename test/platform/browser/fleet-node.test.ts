/**
 * Chrome pid 파일 쓰기 (T-1543 D1) — 원자적으로 쓰고, 이미 있던 파일도 권한이 600 이 된다.
 * 프로필 폴더 지우기 (T-1981) — 쿠키와 Chrome 이 다시 켤 때 쓰는 복원용 상태까지 실제 폴더에서 사라진다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { nodeChromePidFiles, removeProfileFolder } from "../../../src/platform/browser/fleet-node.js";
import { fakeFleetDeps } from "../../helpers/fake-browser.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-chrome-pid-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("nodeChromePidFiles.write", () => {
  it("C16 새로 쓴 파일은 권한 600 이고 쓴 값으로 읽힌다", () => {
    const file = path.join(dir, "run", "chrome.pid");
    const record = { pid: 4242, profileDir: "/profiles/a" };
    nodeChromePidFiles.write(file, record);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(nodeChromePidFiles.read(file)).toEqual(record);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["chrome.pid"]);
  });

  it("C17 이미 0o644 인 파일에 다시 쓰면 600 이 되고 새 값으로 읽힌다", () => {
    const file = path.join(dir, "chrome.pid");
    fs.writeFileSync(file, "{}", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const record = { pid: 99, profileDir: "/profiles/b" };
    nodeChromePidFiles.write(file, record);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(nodeChromePidFiles.read(file)).toEqual(record);
  });
});

describe("프로필 폴더 지우기 — 복원용 상태까지 (T-1981)", () => {
  const FILES = ["Default/Cookies", "Default/Sessions/Session_1", "Default/Sessions/Tabs_1", "Default/Preferences"];
  const profileOf = (project: string) => path.join(dir, project, "browser", "profile");

  function seed(project: string): void {
    for (const file of FILES) {
      const full = path.join(profileOf(project), file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `${project}:${file}`);
    }
  }

  it("PM-27 실제 폴더 지우기는 쿠키와 복원용 상태를 폴더째 지우고 옆 프로젝트는 그대로 둔다", () => {
    seed("daily");
    seed("news");
    expect(removeProfileFolder(profileOf("daily"))).toEqual({ ok: true });
    expect(fs.existsSync(profileOf("daily"))).toBe(false);
    expect(FILES.map((file) => fs.readFileSync(path.join(profileOf("news"), file), "utf-8"))).toEqual(FILES.map((file) => `news:${file}`));
  });

  it("PM-27 clearProfile 이 복원용 상태까지 지워 다음 Chrome 은 빈 프로필로 켜진다", async () => {
    const existedAtLaunch: boolean[] = [];
    const base = fakeFleetDeps();
    const fleet = new BrowserFleet({
      ...base.deps,
      paths: (project) => ({ profileDir: profileOf(project), pidFile: path.join(dir, project, "chrome.pid") }),
      removeProfile: removeProfileFolder,
      launch: (chromePath, args) => {
        existedAtLaunch.push(fs.existsSync(profileOf("daily")));
        return base.deps.launch(chromePath, args);
      },
    });
    seed("daily");
    await fleet.run("daily", "s1", async () => 1);
    expect(await fleet.clearProfile("daily")).toEqual({ ok: true });
    await base.clock.advance(2_000);
    expect((await fleet.run("daily", "s1", async () => 1)).ok).toBe(true);
    expect(existedAtLaunch).toEqual([true, false]);
  });
});
