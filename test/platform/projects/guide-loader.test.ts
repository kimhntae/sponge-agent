import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadGuide, resolveGuideLangDir } from "../../../src/platform/projects/guide-loader.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");

let root: string;
let logger: InMemoryStructuredLogger;
beforeEach(() => {
  // realpath 철자로 짓는다 — 심링크 경유 철자는 G11이 따로 만든다.
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "sponge-guide-")));
  logger = new InMemoryStructuredLogger();
});
afterEach(() => {
  // 권한을 뺀 파일이 남아 있어도 지워지게 되돌린다.
  for (const dir of [path.join(root, "docs", "ko"), path.join(root, "docs", "en")]) {
    if (!fs.existsSync(dir)) continue;
    fs.chmodSync(dir, 0o755);
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (fs.statSync(file).isFile()) fs.chmodSync(file, 0o644);
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf-8");
  return file;
}

const warns = (event: string) => logger.snapshot().filter((e) => e.level === "warn" && e.event === event);
const allWarns = () => logger.snapshot().filter((e) => e.level === "warn");
const indexOf = (toc: string): string => /<index>(.*?)<\/index>/.exec(toc)?.[1] ?? "";
const count = (text: string, needle: string): number => text.split(needle).length - 1;
const README_OK = "# 가이드\n\n## Contents\n\n| 문서 | 내용 |\n|---|---|\n| [02-cli.md](02-cli.md) | 대화형 |\n";
/** 권한 비트가 듣지 않는 실행(root)에서는 "읽을 수 없는 파일"을 만들 수 없다. */
const canDenyRead = process.getuid?.() !== 0;
/** 이벤트의 `error` 필드 — 문자열이 아니면 빈 문자열. */
const errorOf = (entry: unknown): string => {
  const error = (entry as { error?: unknown } | undefined)?.error;
  return typeof error === "string" ? error : "";
};

// The `docs` root a guide lives in: the parent of the language folder `resolveGuideLangDir` picks.
const resolveGuideDir = (installRoot: string): string | undefined => {
  const langDir = resolveGuideLangDir(installRoot);
  return langDir ? path.dirname(langDir) : undefined;
};

describe("resolveGuideDir", () => {
  it("L1 docs/ 에 닻 문서가 있으면 그 폴더다", () => {
    write("docs/ko/01-installation.md", "# 설치");
    expect(resolveGuideDir(root)).toBe(path.join(root, "docs"));
  });

  it("L2 docs/ 는 있으나 닻 문서가 없으면 undefined", () => {
    write("docs/ko/other.md", "# 다른 것");
    expect(resolveGuideDir(root)).toBeUndefined();
  });

  it("L3 옛 레이아웃(docs/guide/)은 가이드가 아니다 — 후보 순회가 없다", () => {
    write("docs/guide/01-installation.md", "# 설치");
    expect(resolveGuideDir(root)).toBeUndefined();
  });

  it("L4 이 저장소에서는 docs 다 — 배포물과 같은 모양", () => {
    expect(resolveGuideDir(REPO_ROOT)).toBe(path.join(REPO_ROOT, "docs"));
    expect(fs.existsSync(path.join(REPO_ROOT, "docs", "ko", "01-installation.md"))).toBe(true);
  });

  it("PM-21 가이드 폴더는 저장소의 dev/ 를 포함하지 않는다 — 가이드 읽기 허용 범위가 내부 문서로 넓어지지 않는다", () => {
    const guide = resolveGuideDir(REPO_ROOT) ?? "";
    expect(guide).not.toBe("");
    for (const internal of ["dev/spec/permission-model.md", "dev/journal.md"]) {
      expect(path.relative(guide, path.join(REPO_ROOT, internal)).startsWith("..")).toBe(true);
    }
  });
});

describe("loadGuide", () => {
  it("G5 두 번 읽어도 글자까지 같고 <index> 는 언어 폴더의 README.md 다 — 경고 0건", () => {
    write("docs/ko/01-installation.md", "# 설치");
    write("docs/ko/02-cli.md", "# CLI");
    write("docs/ko/README.md", README_OK);
    const first = loadGuide(root, logger, realPrompts().guideUsage.body);
    const second = loadGuide(root, logger, realPrompts().guideUsage.body);
    expect(first).toBeDefined();
    expect(second?.toc).toBe(first?.toc);
    expect(indexOf(first?.toc ?? "")).toBe(path.join(root, "docs", "ko", "README.md"));
    expect(count(first?.toc ?? "", "<index>")).toBe(1);
    expect(first?.toc).not.toContain("<location>");
    expect(allWarns()).toEqual([]);
  });

  it("W-2 목차의 <usage> 는 넘긴 문장이다 (T-117 — 문장은 prompts/guide-usage.md)", () => {
    write("docs/ko/01-installation.md", "# 설치");
    write("docs/ko/README.md", README_OK);
    const toc = loadGuide(root, logger, "USAGE-MARK")?.toc ?? "";
    expect(toc.split("\n")[1]).toBe("  <usage>USAGE-MARK</usage>");
  });

  it("G6 본문·다른 파일·하위 폴더는 블록에 실리지 않는다 — 색인 경로만 있다", () => {
    write("docs/ko/01-installation.md", "# 설치\n\nZZ_BODY_MARK 본문");
    write("docs/ko/README.md", README_OK);
    write("docs/ko/notes.txt", "# 텍스트");
    write("docs/ko/sub/03-nested.md", "# 하위");
    const toc = loadGuide(root, logger, realPrompts().guideUsage.body)?.toc ?? "";
    expect(toc).not.toContain("ZZ_BODY_MARK");
    expect(toc).not.toContain("03-nested");
    expect(toc).not.toContain("01-installation");
  });

  it("G7 폴더가 없으면 던지지 않고 undefined — guide.not_found(no_dir) 정확히 1건", () => {
    expect(loadGuide(root, logger, realPrompts().guideUsage.body)).toBeUndefined();
    expect(allWarns()).toHaveLength(1);
    expect(warns("guide.not_found")[0]).toMatchObject({ installRoot: root, reason: "no_dir" });
  });

  it("G-IDX-2 닻 문서는 있고 README 가 없으면 undefined — guide.not_found(no_index) 정확히 1건", () => {
    write("docs/ko/01-installation.md", "# 설치");
    expect(loadGuide(root, logger, realPrompts().guideUsage.body)).toBeUndefined();
    expect(allWarns()).toHaveLength(1);
    expect(warns("guide.not_found")).toHaveLength(1);
    expect(warns("guide.not_found")[0]).toMatchObject({ installRoot: root, reason: "no_index" });
    expect(errorOf(warns("guide.not_found")[0])).not.toBe("");
  });

  it("G-IDX-3 표가 0행이면 guide.index_empty 1건 후 블록은 낸다, 정상 README 는 경고 0건", () => {
    write("docs/ko/01-installation.md", "# 설치");
    write("docs/ko/README.md", "# 가이드\n\n표가 없다");
    const guide = loadGuide(root, logger, realPrompts().guideUsage.body);
    expect(guide).toBeDefined();
    expect(indexOf(guide?.toc ?? "")).toBe(path.join(root, "docs", "ko", "README.md"));
    expect(allWarns()).toHaveLength(1);
    expect(allWarns()[0]?.event).toBe("guide.index_empty");
    expect(warns("guide.index_empty")[0]).toMatchObject({ indexPath: path.join(root, "docs", "ko", "README.md") });

    const okLogger = new InMemoryStructuredLogger();
    write("docs/ko/README.md", README_OK);
    expect(loadGuide(root, okLogger, realPrompts().guideUsage.body)).toBeDefined();
    expect(okLogger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
  });

  it.skipIf(!canDenyRead)("G13 README가 있는데 읽을 수 없으면 undefined — guide.not_found(no_index)에 error가 실려 정확히 1건", () => {
    write("docs/ko/01-installation.md", "# 설치");
    fs.chmodSync(write("docs/ko/README.md", README_OK), 0o000);
    expect(loadGuide(root, logger, realPrompts().guideUsage.body)).toBeUndefined();
    expect(allWarns()).toHaveLength(1);
    expect(warns("guide.not_found")[0]).toMatchObject({ installRoot: root, reason: "no_index" });
    expect(errorOf(warns("guide.not_found")[0])).not.toBe("");
  });

  it("G11 설치 위치를 심링크 경유 철자로 줘도 dir과 <index> 는 realpath 철자다", () => {
    write("docs/ko/01-installation.md", "# 설치");
    write("docs/ko/README.md", README_OK);
    const link = path.join(root, "via-link");
    fs.symlinkSync(root, link);
    const guide = loadGuide(link, logger, realPrompts().guideUsage.body);
    expect(guide).toBeDefined();
    const dir = guide?.dir ?? "";
    expect(path.isAbsolute(dir)).toBe(true);
    expect(dir).toBe(fs.realpathSync(dir));
    expect(dir).toBe(path.join(root, "docs"));
    const index = indexOf(guide?.toc ?? "");
    expect(index).toBe(path.join(root, "docs", "ko", "README.md"));
    expect(index.startsWith(`${dir}${path.sep}`)).toBe(true);
    expect(guide?.toc).not.toContain("via-link");
    expect(guide?.langDir).toBe(path.join(root, "docs", "ko"));
  });

  it("G-IDX-4 <index> 경로는 dir(realpath) 아래다", () => {
    write("docs/ko/01-installation.md", "# 설치");
    write("docs/ko/README.md", README_OK);
    const guide = loadGuide(root, logger, realPrompts().guideUsage.body);
    const relative = path.relative(guide?.dir ?? "", indexOf(guide?.toc ?? ""));
    expect(relative.startsWith("..")).toBe(false);
    expect(path.isAbsolute(relative)).toBe(false);
  });
});

describe("loadGuide — 언어 폴더 선택 (T-003)", () => {
  const seed = (language: string, title: string, anchor = true) => {
    if (anchor) {
      write(`docs/${language}/01-installation.md`, `# ${title}`);
      write(`docs/${language}/README.md`, README_OK);
    } else write(`docs/${language}/other.md`, `# ${title}`);
  };

  it("L-a locale=ko 면 ko 폴더의 색인이 블록에 오른다", () => {
    seed("ko", "설치");
    seed("en", "Install");
    const guide = loadGuide(root, logger, realPrompts().guideUsage.body, "ko");
    expect(guide?.langDir).toBe(path.join(root, "docs", "ko"));
    expect(indexOf(guide?.toc ?? "")).toBe(path.join(root, "docs", "ko", "README.md"));
  });

  it("L-b locale=en 이고 en 폴더에 닻 문서가 있으면 en 폴더다", () => {
    seed("ko", "설치");
    seed("en", "Install");
    const guide = loadGuide(root, logger, realPrompts().guideUsage.body, "en");
    expect(guide?.langDir).toBe(path.join(root, "docs", "en"));
    expect(indexOf(guide?.toc ?? "")).toBe(path.join(root, "docs", "en", "README.md"));
  });

  it("L-c en 설정이라도 en 폴더가 없으면 ko 로 폴백한다 — 경고 0건", () => {
    seed("ko", "설치");
    const guide = loadGuide(root, logger, realPrompts().guideUsage.body, "en");
    expect(guide?.langDir).toBe(path.join(root, "docs", "ko"));
    expect(allWarns()).toEqual([]);
  });

  it("L-d en 폴더는 있으나 닻 문서가 없으면 ko 로 폴백한다", () => {
    seed("ko", "설치");
    seed("en", "Other", false);
    expect(loadGuide(root, logger, realPrompts().guideUsage.body, "en")?.langDir).toBe(path.join(root, "docs", "ko"));
  });

  it("L-e (D-U1) locale 이 없거나 알 수 없는 값이면 폴백 언어 en 이다", () => {
    seed("ko", "설치");
    seed("en", "Install");
    expect(loadGuide(root, logger, realPrompts().guideUsage.body)?.langDir).toBe(path.join(root, "docs", "en"));
    expect(loadGuide(root, logger, realPrompts().guideUsage.body, "fr" as never)?.langDir).toBe(path.join(root, "docs", "en"));
  });

  it("LR-14 ko·en 둘 다 있으면 locale=ko 는 ko, locale=en 은 en", () => {
    seed("ko", "설치");
    seed("en", "Install");
    expect(loadGuide(root, logger, realPrompts().guideUsage.body, "ko")?.langDir).toBe(path.join(root, "docs", "ko"));
    expect(loadGuide(root, logger, realPrompts().guideUsage.body, "en")?.langDir).toBe(path.join(root, "docs", "en"));
  });

  it("LR-15 en 만 있고 locale=ko 면 폴백 언어 en 이다 — 경고 0건", () => {
    seed("en", "Install");
    expect(loadGuide(root, logger, realPrompts().guideUsage.body, "ko")?.langDir).toBe(path.join(root, "docs", "en"));
    expect(allWarns()).toEqual([]);
  });

  it("LR-16 ko 만 있고 locale=en 이면 ko 가이드를 쓴다 — 가이드가 없는 것보다 낫다, 경고 0건", () => {
    seed("ko", "설치");
    const guide = loadGuide(root, logger, realPrompts().guideUsage.body, "en");
    expect(guide?.langDir).toBe(path.join(root, "docs", "ko"));
    expect(indexOf(guide?.toc ?? "")).toBe(path.join(root, "docs", "ko", "README.md"));
    expect(allWarns()).toEqual([]);
  });

  it("LR-16b 언어 폴더가 하나도 없으면 던지지 않고 undefined — guide.not_found 1건", () => {
    write("docs/README.md", "# 라우터");
    expect(loadGuide(root, logger, realPrompts().guideUsage.body, "en")).toBeUndefined();
    expect(warns("guide.not_found")).toHaveLength(1);
  });

  it("LR-17 후보는 locale=en 이면 [en, ko], locale=ko 이면 [ko, en] — 한 언어를 두 번 확인하지 않는다", () => {
    const probed = (locale: "en" | "ko"): string[] => {
      const spy = vi.spyOn(fs, "existsSync");
      try {
        expect(resolveGuideLangDir(root, locale)).toBeUndefined();
        return spy.mock.calls
          .map(([p]) => String(p))
          .filter((p) => p.endsWith(`${path.sep}01-installation.md`))
          .map((p) => path.basename(path.dirname(p)));
      } finally {
        spy.mockRestore();
      }
    };
    expect(probed("en")).toEqual(["en", "ko"]);
    expect(probed("ko")).toEqual(["ko", "en"]);
  });

  it("L-f dir 은 어느 언어든 docs 루트(경계 입력)이고 langDir 은 그 하위다", () => {
    seed("ko", "설치");
    seed("en", "Install");
    write("docs/README.md", "# 라우터");
    for (const locale of ["ko", "en"] as const) {
      const guide = loadGuide(root, logger, realPrompts().guideUsage.body, locale);
      expect(guide?.dir).toBe(path.join(root, "docs"));
      expect(guide?.langDir?.startsWith(`${guide?.dir}${path.sep}`)).toBe(true);
      expect(indexOf(guide?.toc ?? "")).toBe(path.join(root, "docs", locale, "README.md"));
    }
  });
});
