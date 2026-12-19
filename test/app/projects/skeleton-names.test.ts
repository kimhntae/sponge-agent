/**
 * 옛 판 프로젝트가 받지 못한 뼈대 이름 — 판정·기록·사용 여부 (T-1424 §5 SN-A1~A5).
 *
 * project.json 은 가짜 저장소(메모리)로, 집 바로 아래 목록은 인자로 준다. 판정이 한 번만 쓰이는지,
 * 풀린 이름을 sponge 가 만든 뒤에도 다시 잡지 않는지, 쓰기 실패에 기능이 켜지지 않는지를 본다.
 */
import { describe, expect, it } from "vitest";
import { SkeletonNames } from "../../../src/app/projects/skeleton-names.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { makeLogger } from "../../helpers/logger.js";

const ID = "stocks";

function fakeManifests(initial: ProjectManifest, top: { dirs: string[]; files: string[] }, options: { failWrite?: boolean } = {}) {
  let manifest = initial;
  let writes = 0;
  return {
    get manifest() {
      return manifest;
    },
    get writes() {
      return writes;
    },
    top,
    store: {
      loadManifest: () => ({ ok: true as const, value: manifest }),
      updateManifest: (_id: string, mutate: (m: ProjectManifest) => ProjectManifest) => {
        const next = mutate(manifest);
        if (next === manifest) return { ok: true as const, manifest };
        if (options.failWrite) return { ok: false as const, reason: "disk full" };
        writes += 1;
        manifest = next;
        return { ok: true as const, manifest };
      },
      listTopLevel: () => top,
    },
  };
}

const base = (templateVersion: number, extra: Partial<ProjectManifest> = {}): ProjectManifest => ({
  name: ID,
  createdAt: "2026-07-05T00:00:00.000Z",
  templateVersion,
  agent: {},
  ...extra,
});

describe("SkeletonNames (T-1424)", () => {
  it.each([3, 4])("SN-A1 %d판 프로젝트는 판정할 이름이 없어 project.json 을 쓰지 않는다", (version) => {
    const fake = fakeManifests(base(version), { dirs: ["STRUCTURE.md", "archive", "skills", "inbox"], files: ["PROJECT.md"] });
    const names = new SkeletonNames({ manifests: fake.store });
    expect(names.held(ID)).toEqual([]);
    expect(names.usable(ID, "STRUCTURE.md")).toBe(true);
    expect(names.usable(ID, "archive")).toBe(true);
    expect(fake.writes).toBe(0);
    expect(fake.manifest.skeletonNames).toBeUndefined();
  });

  it("SN-A2 1판 프로젝트에 사용자 STRUCTURE.md 가 있으면 held 로 한 번 기록하고, 두 번째는 쓰지 않는다", () => {
    const fake = fakeManifests(base(1), { dirs: ["STRUCTURE.md", "docs"], files: ["PROJECT.md"] });
    const names = new SkeletonNames({ manifests: fake.store });
    expect(names.held(ID)).toEqual(["STRUCTURE.md"]);
    expect(fake.manifest.skeletonNames).toEqual({ through: 4, held: ["STRUCTURE.md"] });
    expect(fake.writes).toBe(1);
    expect(names.usable(ID, "STRUCTURE.md")).toBe(false);
    expect(names.held(ID)).toEqual(["STRUCTURE.md"]);
    expect(fake.writes).toBe(1);
  });

  it("SN-A2 이름이 집에 없으면 sponge 것으로 기록되고 쓸 수 있다", () => {
    const fake = fakeManifests(base(1), { dirs: ["docs"], files: ["PROJECT.md"] });
    const names = new SkeletonNames({ manifests: fake.store });
    expect(names.usable(ID, "STRUCTURE.md")).toBe(true);
    expect(fake.manifest.skeletonNames).toEqual({ through: 4, held: [] });
  });

  it("SN-A3 release 뒤에는 쓸 수 있고, sponge 가 그 이름을 만들어도 다시 잡지 않는다", () => {
    const fake = fakeManifests(base(1), { dirs: ["STRUCTURE.md"], files: [] });
    const names = new SkeletonNames({ manifests: fake.store });
    expect(names.held(ID)).toEqual(["STRUCTURE.md"]);
    expect(names.release(ID, "STRUCTURE.md")).toBe(true);
    expect(names.usable(ID, "STRUCTURE.md")).toBe(true);
    // The user's folder moved to STRUCTURE.md-1, sponge made its own STRUCTURE.md: still released.
    fake.top.dirs = ["STRUCTURE.md-1"];
    fake.top.files = ["STRUCTURE.md"];
    expect(names.held(ID)).toEqual([]);
    expect(names.usable(ID, "STRUCTURE.md")).toBe(true);
  });

  it("SN-A3 두 이름 중 A 만 풀렸으면 A 는 쓰고 B 는 아직 못 쓴다", () => {
    const fake = fakeManifests(base(1, { skeletonNames: { through: 4, held: ["STRUCTURE.md", "inbox"] } }), {
      dirs: ["STRUCTURE.md"],
      files: [],
    });
    const names = new SkeletonNames({ manifests: fake.store });
    names.release(ID, "STRUCTURE.md");
    expect(fake.manifest.skeletonNames?.held).toEqual(["inbox"]);
    expect(names.usable(ID, "STRUCTURE.md")).toBe(true);
  });

  it("SN-A4 release 뒤 hold 하면 다시 held 이고 못 쓴다", () => {
    const fake = fakeManifests(base(1), { dirs: ["STRUCTURE.md"], files: [] });
    const names = new SkeletonNames({ manifests: fake.store });
    names.held(ID);
    names.release(ID, "STRUCTURE.md");
    expect(names.hold(ID, "STRUCTURE.md")).toBe(true);
    expect(names.held(ID)).toEqual(["STRUCTURE.md"]);
    expect(names.usable(ID, "STRUCTURE.md")).toBe(false);
  });

  it("SN-A5 판정을 기록하지 못하면 held 는 undefined, usable 은 false 이고 경고가 남는다", () => {
    const logger = makeLogger();
    const fake = fakeManifests(base(1), { dirs: ["docs"], files: [] }, { failWrite: true });
    const names = new SkeletonNames({ manifests: fake.store, logger });
    expect(names.held(ID)).toBeUndefined();
    expect(names.usable(ID, "STRUCTURE.md")).toBe(false);
    expect(logger.warn.mock.calls.filter((call) => call[0] === "project.skeleton_names.failed").length).toBeGreaterThanOrEqual(1);
  });

  it("SN-A5 project.json 을 읽지 못하면 usable 은 false 다", () => {
    const logger = makeLogger();
    const names = new SkeletonNames({
      manifests: {
        loadManifest: () => ({ ok: false, reason: "corrupt" }),
        updateManifest: () => ({ ok: false, reason: "corrupt" }),
        listTopLevel: () => ({ dirs: [], files: [] }),
      },
      logger,
    });
    expect(names.usable(ID, "STRUCTURE.md")).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("project.skeleton_names.failed", { projectId: ID, step: "load" });
  });

  const ioError = (code: string): Error => Object.assign(new Error(`${code}: io failure`), { code });

  const thrownBy = (action: () => unknown): unknown => {
    try {
      action();
    } catch (error) {
      return error;
    }
    return "did not throw";
  };

  it("SN-A6 project.json 읽기가 IO 오류로 던지면 held·usable 도 그 오류를 던진다", () => {
    const error = ioError("EACCES");
    const fake = fakeManifests(base(1), { dirs: [], files: [] });
    const names = new SkeletonNames({
      manifests: {
        ...fake.store,
        loadManifest: () => {
          throw error;
        },
      },
    });
    expect(thrownBy(() => names.held(ID))).toBe(error);
    expect(thrownBy(() => names.usable(ID, "STRUCTURE.md"))).toBe(error);
  });

  it("SN-A6 폴더 나열이 IO 오류로 던지면 held·usable 도 그 오류를 던진다", () => {
    const error = ioError("EIO");
    const fake = fakeManifests(base(1), { dirs: [], files: [] });
    const names = new SkeletonNames({
      manifests: {
        ...fake.store,
        listTopLevel: () => {
          throw error;
        },
      },
    });
    expect(thrownBy(() => names.held(ID))).toBe(error);
    expect(thrownBy(() => names.usable(ID, "STRUCTURE.md"))).toBe(error);
  });

  it.each(["loadManifest", "listTopLevel"] as const)(
    "SN-A6 %s 의 IO 오류로 던질 때는 판정을 기록하지 않고 실패 경고도 남기지 않는다",
    (failing) => {
      const logger = makeLogger();
      const fake = fakeManifests(base(1), { dirs: ["STRUCTURE.md"], files: [] });
      const names = new SkeletonNames({
        manifests: {
          ...fake.store,
          [failing]: () => {
            throw ioError("EIO");
          },
        },
        logger,
      });
      expect(() => names.held(ID)).toThrow(/EIO/);
      expect(() => names.usable(ID, "STRUCTURE.md")).toThrow(/EIO/);
      expect(fake.writes).toBe(0);
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it("SN-A7 release·hold 는 기록을 쓰지 못하면 false 이고 던지지 않는다", () => {
    const logger = makeLogger();
    const fake = fakeManifests(base(1, { skeletonNames: { through: 4, held: ["inbox"] } }), { dirs: [], files: [] }, { failWrite: true });
    const names = new SkeletonNames({ manifests: fake.store, logger });
    expect(names.release(ID, "inbox")).toBe(false);
    expect(names.hold(ID, "STRUCTURE.md")).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("project.skeleton_names.failed", { projectId: ID, step: "write" });
  });
});
