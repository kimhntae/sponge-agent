import { describe, it, expect } from "vitest";
import { securityAuditText } from "../../../src/core/security/security-audit-text.js";

const HANGUL = /[가-힣]/;

describe("T-1644·T-1645 securityAuditText — 파일 권한·hook 문장과 보고서 틀", () => {
  const rendered = (locale: "ko" | "en"): Array<[string, string, string[]]> => {
    const text = securityAuditText(locale);
    const path = "/tmp/x";
    const command = "chmod 600 /tmp/x";
    return [
      ["plainSecretFix", text.plainSecretFix(path, false), [path, "600"]],
      ["plainSecretExposedFix", text.plainSecretFix(path, true), [`chmod 600 ${path}`]],
      ["dataDirPermissions", text.dataDirPermissions("755", path), ["755", path]],
      ["dataDirUnreadable", text.dataDirUnreadable("ENOTDIR", path), ["ENOTDIR", path]],
      ["stateDirNotFound", text.stateDirNotFound(path), [path]],
      ["stateDirSymlink", text.stateDirSymlink(path), [path]],
      ["stateDirSymlinkFix", text.stateDirSymlinkFix, []],
      ["stateDirPermissions", text.stateDirPermissions("644", path), ["644", path]],
      ["configNotFound", text.configNotFound(path), [path]],
      ["configSymlink", text.configSymlink(path), [path]],
      ["configWorldReadable", text.configWorldReadable("644", path), ["644", path]],
      ["configWorldWritable", text.configWorldWritable("644", path), ["644", path]],
      ["sessionsDirPermissions", text.sessionsDirPermissions("644", path), ["644", path]],
      ["hookWorldWritable", text.hookWorldWritable("644", path), ["644", path]],
      ["hookNotExecutable", text.hookNotExecutable(path), [path]],
      ["stateDirUnreadable", text.stateDirUnreadable("ENOTDIR", path), ["ENOTDIR", path]],
      ["configUnreadable", text.configUnreadable("ENOTDIR", path), ["ENOTDIR", path]],
      ["sessionsDirUnreadable", text.sessionsDirUnreadable("ENOTDIR", path), ["ENOTDIR", path]],
      ["hookUnreadable", text.hookUnreadable("ENOTDIR", path), ["ENOTDIR", path]],
      ["hookDirUnreadable", text.hookDirUnreadable("ENOTDIR", path), ["ENOTDIR", path]],
      ["configContentUnchecked", text.configContentUnchecked("bad JSON", path), ["bad JSON", path]],
      ["runFix", text.runFix(command), [command]],
      ["reportTitle", text.reportTitle("2026-01-02T03:04:05.000Z"), ["sponge security audit", "2026-01-02T03:04:05.000Z"]],
      ["noIssues", text.noIssues, []],
      ["summary", text.summary(11, 22, 33), ["11", "22", "33"]],
      ["criticalExit", text.criticalExit, ["1"]],
      ["uncheckedExit", text.uncheckedExit, ["2"]],
      ["fixFlagRenamed", text.fixFlagRenamed, ["--how-to-fix"]],
    ];
  };

  it("T-1699 TX1 설정을 못 읽은 문장은 비밀값·Gateway 검사를 못 했다고 말한다", () => {
    const sentence = (locale: "ko" | "en") => securityAuditText(locale).configContentUnchecked("<reason>", "<path>");
    for (const word of ["<reason>", "<path>", "비밀값", "Gateway"]) expect(sentence("ko")).toContain(word);
    for (const word of ["<reason>", "<path>", "secret", "Gateway"]) expect(sentence("en")).toContain(word);
  });

  it.each(["ko", "en"] as const)("T-1710 TX1 %s — 받은 이유와 경로가 그대로 들어가고 자리표시자가 남지 않는다", (locale) => {
    const sentence = securityAuditText(locale).configContentUnchecked("<reason>", "<path>");
    expect(sentence).toContain("<reason>");
    expect(sentence).toContain("<path>");
    expect(sentence).not.toMatch(/[{}]/);
    expect(HANGUL.test(sentence)).toBe(locale === "ko");
  });

  it.each(["ko", "en"] as const)("T-1700 TX2 %s — 폴더를 못 읽은 문장은 파일용 문장과 다르다", (locale) => {
    const text = securityAuditText(locale);
    const folder = text.hookDirUnreadable("<code>", "<path>");
    expect(folder).toContain("<code>");
    expect(folder).toContain("<path>");
    expect(folder).not.toBe(text.hookUnreadable("<code>", "<path>"));
  });

  it.each(["ko", "en"] as const)("T-1644 C1 %s — 모든 문장이 비어 있지 않고 받은 값을 담는다", (locale) => {
    for (const [name, sentence, values] of rendered(locale)) {
      expect(sentence.trim(), name).not.toBe("");
      expect(HANGUL.test(sentence), name).toBe(locale === "ko");
      for (const value of values) expect(sentence, name).toContain(value);
    }
  });
});
