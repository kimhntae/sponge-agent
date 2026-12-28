/**
 * 사용자 프로필 파일의 IO (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-50~53).
 *
 * 핵심은 "없을 때만 만든다"다 — 사용자가 손으로 채운 파일을 기동이 덮어쓰면 되돌릴 길이 없다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { INITIAL_USER_PROFILE } from "../../../src/core/projects/user-profile.js";
import { UserProfileStore } from "../../../src/platform/projects/user-profile-store.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dataDir: string;
let file: string;
let store: UserProfileStore;

beforeEach(() => {
  dataDir = makeTempDir("sponge-user-profile-");
  file = dataLayout(dataDir).userProfileFile;
  store = new UserProfileStore(file);
});

afterEach(() => {
  cleanupDir(dataDir);
});

describe("UserProfileStore", () => {
  it("UP-50 파일이 없으면 ensureInitial 이 초기 본문으로 만든다 — 영어 한 벌", () => {
    expect(store.ensureInitial(INITIAL_USER_PROFILE)).toBe(true);
    const body = fs.readFileSync(file, "utf-8");
    expect(body).toBe(INITIAL_USER_PROFILE);
    expect(body.startsWith("# User\n")).toBe(true);
    expect(body).toContain("- Name:");
    expect(file).toBe(path.join(dataDir, "shared", "USER.md"));
  });

  it("UP-51 사용자가 채운 파일은 ensureInitial 을 두 번 불러도 본문과 mtime 이 그대로다", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const mine = "# User\n\n- Name: 태\n- 내가 손으로 쓴 줄\n";
    fs.writeFileSync(file, mine, "utf-8");
    const past = new Date("2026-01-02T03:04:05Z");
    fs.utimesSync(file, past, past);

    expect(store.ensureInitial(INITIAL_USER_PROFILE)).toBe(false);
    expect(store.ensureInitial(INITIAL_USER_PROFILE)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe(mine);
    expect(fs.statSync(file).mtimeMs).toBe(past.getTime());
  });

  it("UP-52 빈 파일도 있는 파일이다 — 건드리지 않는다", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "", "utf-8");
    expect(store.ensureInitial(INITIAL_USER_PROFILE)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe("");
    expect(store.read()).toBe("");
  });

  it("UP-53 공용 구역 폴더가 없으면 read 는 '없음'이고 write 는 폴더를 만들어 쓴다 — 임시 파일이 남지 않는다", () => {
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    expect(store.read()).toBeUndefined();

    expect(store.write("# User\n\n- Name: 태\n")).toEqual({ ok: true });
    expect(store.read()).toBe("# User\n\n- Name: 태\n");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["USER.md"]);

    // 덮어써도 남는 것은 그 파일 하나다.
    expect(store.write("# User\n")).toEqual({ ok: true });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["USER.md"]);
    expect(store.read()).toBe("# User\n");
  });

  it("UP-53 쓸 수 없는 자리면 write 는 던지지 않고 실패를 돌려주고, 읽기 실패는 '없음'과 구별된다", () => {
    // 공용 구역 자리에 파일이 있어 그 아래에 쓸 수 없다.
    fs.writeFileSync(path.join(dataDir, "shared"), "not a folder", "utf-8");
    const result = store.write("x");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).not.toBe("");
    // 없는 것이 아니라 읽을 수 없는 것이다 — undefined 로 뭉개지 않는다.
    expect(() => store.read()).toThrow();
  });
});

describe("데이터 폴더를 처음 만드는 자리 — 사용자 프로필 (T-2337)", () => {
  const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  it.each([0o022, 0o002])("SA-14·SA-15 umask %o — 만든 폴더는 700, 있던 폴더는 그대로", (mask) => {
    process.umask(mask);
    fs.chmodSync(dataDir, 0o755);
    const layout = dataLayout(path.join(dataDir, "data"));
    new UserProfileStore(layout.userProfileFile).ensureInitial(INITIAL_USER_PROFILE);
    expect([dataDir, layout.root, layout.sharedDir].map(mode)).toEqual(["755", "700", "700"]);
  });
});
