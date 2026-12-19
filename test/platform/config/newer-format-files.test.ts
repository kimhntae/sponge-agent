/**
 * T-1760 — 형식 때문에 읽기 전용으로 두는 파일을 모으는 한 곳(설정 파일 먼저, 그다음 상태 파일).
 * 기동 알림·`status`·`sponge doctor` 가 이 목록을 함께 쓴다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import { collectNewerFormatFiles } from "../../../src/platform/config/newer-format-files.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { fileFingerprint } from "../../helpers/doctor-fixture.js";

let dataDir: string;
let layout: DataLayout;

beforeEach(() => {
  dataDir = makeTempDir("newer-files-");
  layout = dataLayout(dataDir);
});
afterEach(() => cleanupDir(dataDir));

const write = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

describe("collectNewerFormatFiles (T-1760)", () => {
  it("T-1760 NF-1 설정 파일이 맨 앞, 다음이 상태 파일", () => {
    const cron = layout.projectState("p").cronFile;
    write(cron, { version: 3, jobs: [] });
    const result = collectNewerFormatFiles({ layout, config: { path: layout.configFile, raw: { version: 2 } } });
    expect(result.files.map((file) => file.path)).toEqual([layout.configFile, cron]);
    expect(result.scanError).toBeUndefined();
  });

  it("T-1760 NF-2 정상이면 비어 있고, 설정을 넘기지 않으면 상태 파일만", () => {
    const cron = layout.projectState("p").cronFile;
    write(cron, { version: 2, jobs: [] });
    expect(collectNewerFormatFiles({ layout, config: { path: layout.configFile, raw: { version: 1 } } })).toEqual({ files: [] });
    write(cron, { version: 3, jobs: [] });
    expect(collectNewerFormatFiles({ layout }).files.map((file) => file.path)).toEqual([cron]);
  });

  it("T-1760 NF-3 훑기가 던져도 던지지 않고, 이미 안 설정 파일과 scanError 를 돌려준다", () => {
    const error = new Error("scan");
    const result = collectNewerFormatFiles({
      layout,
      config: { path: layout.configFile, raw: { version: 2 } },
      find: () => {
        throw error;
      },
    });
    expect(result.files.map((file) => file.path)).toEqual([layout.configFile]);
    expect(result.scanError).toBe(error);
  });

  it("T-1760 NF-4 세 종류와 승인 기록의 결과를 싣고, 파일을 바꾸지 않는다", () => {
    const version = layout.projectState("a").cronFile;
    const fields = layout.projectState("b").cronFile;
    const older = layout.projectState("c").cronFile;
    const approvals = layout.projectState("d").skillApprovalsFile;
    write(version, { version: 3, jobs: [] });
    write(fields, { version: 2, jobs: [], futureTop: 1 });
    write(older, { version: 1, jobs: [] });
    write(approvals, { $version: 2, s: { approvedAt: "x" } });
    const before = fileFingerprint(dataDir);
    const { files } = collectNewerFormatFiles({ layout });
    expect(files.map((file) => [file.path, file.newer.kind, file.consequence])).toEqual([
      [version, "version", undefined],
      [fields, "fields", undefined],
      [older, "older", undefined],
      [approvals, "version", "project_skills_off"],
    ]);
    expect(fileFingerprint(dataDir)).toEqual(before);
  });
});
