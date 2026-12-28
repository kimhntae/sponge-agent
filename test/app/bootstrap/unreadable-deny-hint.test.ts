/**
 * 읽을 수 없는 경로의 거부 뒤에는 "작업 폴더로 복사하라"가 붙지 않는다 — 실제 조립을 지나 모델이 받는 글로 본다 (T-2263).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { makeAssembledSession, OWNER } from "../../helpers/assembled-session.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const SCHEDULED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const UNREADABLE_HINT =
  " It cannot be read, and it cannot be copied into the work folder either. When something is refused, do not work around it another way — tell the user what was blocked and why.";
const COPY_HINT = "creating or copying the files you need inside it";
const WORK_FOLDER = "The work folder is";
const PROFILE = "T2263_PROFILE_BAIT";

describe("읽을 수 없는 경로의 거부 안내 — 실제 조립 (T-2263)", () => {
  let home: string;
  let profile: string;
  beforeEach(() => {
    home = fs.realpathSync(makeTempDir("sponge-unreadable-hint-"));
    fs.mkdirSync(path.join(home, ".sponge", "projects", "main"), { recursive: true });
    profile = path.join(home, ".sponge", "shared", "USER.md");
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    fs.writeFileSync(profile, PROFILE, "utf-8");
  });
  afterEach(() => cleanupDir(home));

  it("PM-25 E1 예약 실행이 사용자 프로필을 읽으면 읽을 수도 복사할 수도 없다는 안내만 붙는다", async () => {
    const session = makeAssembledSession(home);
    const text = await session.call("read_file", { path: profile }, SCHEDULED);
    expect(text).toContain("DENIED by tool policy");
    expect(text).toContain(UNREADABLE_HINT);
    expect(text).not.toContain(WORK_FOLDER);
    expect(text).not.toContain(COPY_HINT);
    expect(text).not.toContain(PROFILE);
    expect(session.asked()).toBe(0);
  });

  it.each([
    ["read_file", "/proc/self/environ"],
    ["read_file", "/dev/stderr"],
    ["write_file", "/proc/self/environ"],
    ["write_file", "/dev/stderr"],
  ])("E2 소유자의 %s %s — Gateway 프로세스 경로도 같은 안내만 붙는다", async (tool, target) => {
    const session = makeAssembledSession(home);
    const text = await session.call(tool, tool === "write_file" ? { path: target, content: "x" } : { path: target }, OWNER);
    expect(text).toContain("DENIED by tool policy");
    expect(text).toContain(UNREADABLE_HINT);
    expect(text).not.toContain(WORK_FOLDER);
    expect(text).not.toContain(COPY_HINT);
    expect(session.asked()).toBe(0);
  });

  it("E3 제3자 세션이 사용자 프로필을 읽으면 두 안내 모두 없다", async () => {
    const session = makeAssembledSession(home);
    const text = await session.call("read_file", { path: profile }, THIRD);
    expect(text).toContain("DENIED by tool policy");
    expect(text).not.toContain("cannot be copied");
    expect(text).not.toContain(WORK_FOLDER);
    expect(text).not.toContain(COPY_HINT);
    expect(text).not.toContain(PROFILE);
    expect(session.asked()).toBe(0);
  });

  it("E4 소유자가 읽을 수 있는 사용자 프로필에 쓰면 작업 폴더와 대안이 그대로 붙는다", async () => {
    const session = makeAssembledSession(home);
    const text = await session.call("write_file", { path: profile, content: "x" }, OWNER);
    expect(text).toContain("DENIED by tool policy");
    expect(text).toContain(WORK_FOLDER);
    expect(text).toContain(COPY_HINT);
    expect(text).not.toContain("cannot be copied");
    expect(fs.readFileSync(profile, "utf-8")).toBe(PROFILE);
  });
});
