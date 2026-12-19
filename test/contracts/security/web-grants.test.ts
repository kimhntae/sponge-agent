/** PM-33 영구 승인 파일의 모양 (T-2040 §5 F1~F3). 모양이 바뀌면 이미 저장된 승인을 못 읽는다. */
import { describe, expect, it } from "vitest";
import { webGrantFileFormat } from "../../../src/contracts/security/web-grants.js";
import { validateProjectManifest } from "../../../src/contracts/projects/manifest.js";

const FILE = '{"version":1,"grants":[{"site":"b.com","domain":true,"grantedAt":"2026-12-14T00:00:00.000Z","via":"telegram"}]}';

const parse = (text: string) => webGrantFileFormat.parse(JSON.parse(text));

describe("web-grants.json", () => {
  it("PM-33 F1 고정 글자를 그대로 읽는다", () => {
    expect(parse(FILE)).toEqual({ ok: true, value: JSON.parse(FILE) });
  });

  it("PM-33 F2 더 새 판은 손상이 아니라 새 파일로 가른다 — 덮어쓰지 않는다", () => {
    const read = parse('{"version":2,"grants":[]}');
    expect(read.ok).toBe(false);
    expect(read).toHaveProperty("newer");
  });

  it.each([
    ["승인 칸 빠짐", '{"version":1,"grants":[{"site":"b.com"}]}'],
    ["배열이 아님", '{"version":1,"grants":{}}'],
  ])("PM-33 F2 %s 은 손상이다", (_what, text) => {
    const read = parse(text);
    expect(read.ok).toBe(false);
    expect(read).not.toHaveProperty("newer", expect.anything());
  });

  it("PM-33 F3 승인을 project.json 에 두면 옛 빌드는 그 프로젝트를 읽기 전용으로 연다 — 그래서 따로 둔다", () => {
    const manifest = { name: "p", createdAt: "2026-12-14T00:00:00.000Z", templateVersion: 1, agent: { defaultModel: "default" } };
    expect(validateProjectManifest(manifest)).toMatchObject({ ok: true });
    expect(validateProjectManifest(manifest)).not.toHaveProperty("readOnly");
    expect(validateProjectManifest({ ...manifest, webGrants: [] })).toMatchObject({ ok: true, readOnly: expect.anything() });
  });
});
