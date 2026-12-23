/**
 * 저장소에 번들된 web 스킬 — `web-access`(차단 시 보고 규칙)와 `naver-local-search`(공식 API).
 *
 * 실제 `skills/` 디렉토리를 읽어 frontmatter가 파싱되고 gating이 의도대로 동작하는지 본다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SkillLoader } from "../../../src/platform/skills/loader.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";

const BUNDLED = path.resolve("skills");

function loader(): SkillLoader {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-skill-empty-"));
  return new SkillLoader({ approvalsFileFor: testApprovalsFileFor, bundledSkillsDir: BUNDLED, userSkillsDir: empty });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("번들 web 스킬", () => {
  it("web-access는 requires가 없어 항상 활성이고, 차단 시 보고 규칙이 description에 실린다", async () => {
    const skills = await loader().loadEligibleSkills();
    const skill = skills.find((s) => s.name === "web-access");
    expect(skill).toBeDefined();
    // lazy-load: 프롬프트엔 description만 실린다 — 규칙의 핵심이 거기 있어야 한다.
    expect(skill!.description).toMatch(/CAPTCHA/);
    expect(skill!.description).toMatch(/web_search/);
    expect(skill!.description).toMatch(/web_fetch/);
    expect(skill!.description).toMatch(/official API/);
    expect(skill!.description).toMatch(/fake request values/);
    expect(skill!.description).toMatch(/internal API/);
  });

  it("web-access body: ladder in order, shell page vs blocked, no browser via bash, every forbidden line (T-1464)", async () => {
    const skills = await loader().loadEligibleSkills();
    const body = skills.find((s) => s.name === "web-access")!.body;
    // C-S1: steps appear in order.
    const s = body.indexOf("{{tool:web_search}}");
    const f = body.indexOf("{{tool:web_fetch}}");
    const a = body.indexOf("Official API or public data");
    expect(s).toBeGreaterThan(-1);
    expect(f).toBeGreaterThan(s);
    expect(a).toBeGreaterThan(f);
    // C-S2: the answer names the step reached.
    expect(body).toMatch(/which step you reached/);
    // C-S3 (T-046 D15): step 4 is the browser tool, asked per site, after the official API; never a browser via bash.
    const b = body.indexOf("{{tool:browser_open}}");
    expect(b).toBeGreaterThan(a);
    expect(body).toMatch(/step 4 asks the user once per site/);
    expect(body).not.toMatch(/no browser tool yet/i);
    expect(body).toMatch(/Do not start a browser with `\{\{tool:bash\}\}`/);
    // R-15: the page-number line is narrowed to the addresses of responses the page loaded.
    const internalLine = body.split("\n").find((l) => l.startsWith("- **Call internal APIs**"))!;
    expect(internalLine).toMatch(/\{\{tool:browser_responses\}\}\) and calling it with another page number/);
    expect(internalLine).not.toMatch(/page numbers in addresses you saw/);
    // C-S4: the five forbidden lines.
    expect(body).toMatch(/headers, the User-Agent or a browser fingerprint/);
    expect(body).toMatch(/Solve a CAPTCHA/);
    expect(body).toMatch(/cookies or sessions/);
    expect(body).toMatch(/Repeat a blocked request/);
    expect(body).toMatch(/internal endpoints/);
    // T-1997: after a block the skill says what the tool's notice says — the browser once, then stop.
    const fetchStep = body.split("\n").find((l) => l.startsWith("2. "))!;
    expect(fetchStep).toMatch(/If the site blocks the request, go straight to step 4 and open the page there once/);
    const repeatLine = body.split("\n").find((l) => l.startsWith("- **Repeat a blocked request**"))!;
    expect(repeatLine).toMatch(/do not send that request again\. Open the page in the browser once/);
    expect(repeatLine).toMatch(/blocked too or shows a CAPTCHA, stop and report/);
    // C-S5: a 200 shell page is "needs a browser", not "blocked"; the block-signal list has no "empty" entry.
    expect(body).toMatch(/HTTP `200` but the body is only a shell/);
    const blockedLine = body.split("\n").find((l) => l.startsWith("- **Blocked**"))!;
    expect(blockedLine).not.toMatch(/empty/i);
  });

  it("web-access: 스크립트가 그리는 페이지는 바로 브라우저로 열어도 된다 — 시키지는 않는다 (T-2184)", async () => {
    const skill = (await loader().loadEligibleSkills()).find((s) => s.name === "web-access")!;
    // A1: a permission, not an order — going through the earlier steps first stays fine.
    for (const text of [skill.description, skill.body]) {
      expect(text).toMatch(/a script draws/);
      expect(text).toMatch(/may be opened/);
      expect(text).not.toMatch(/start (with|at) (step 4|\{\{tool:browser_open\}\})/i);
    }
    expect(skill.body).toMatch(/going through the earlier steps first is fine too/);
    // A2: web_fetch first stays the default; the exception is one sentence and orders nothing.
    const opening = MODEL_COPY.tools.browser_open;
    expect(opening).toContain("Try {{tool:web_fetch}} first unless scripts draw the page. ");
    expect(opening).not.toMatch(/(start|open|begin)[^.]*browser[^.]* first/i);
    // A3: a block or a stand-in source is always named; the short form is only for a page the browser opened.
    expect(skill.description).toMatch(/stopped you/);
    expect(skill.description).toMatch(/another source/);
    const report = skill.body.split("\n").find((l) => l.includes("which step you reached"))!;
    expect(report).toMatch(/which site and by which signal/);
    expect(report).toMatch(/If the browser opened the page right away, naming the source is enough/);
  });

  it("document-to-action-items는 gating 없이 항상 활성이다 (T-297)", async () => {
    const skills = await loader().loadEligibleSkills();
    const matches = skills.filter((s) => s.name === "document-to-action-items");
    expect(matches).toHaveLength(1);
    const skill = matches[0]!;
    expect(skill.source).toBe("bundled");
    expect(skill.description.length).toBeGreaterThan(0);
    // No requirements — eligible in any environment.
    expect(skill.metadata).toEqual({});
    // T-2080: the skill names no origin itself — the third-party notice names it.
    const raw = fs.readFileSync(path.join(BUNDLED, "document-to-action-items", "SKILL.md"), "utf8");
    expect(raw).not.toMatch(/^source:/m);
    // Contract of the body: proposals only, scheduled-run limit, both input kinds, citations.
    expect(skill.body).toMatch(/only \*\*proposed\*\*/);
    expect(skill.body).toMatch(/scheduled run/);
    expect(skill.body).toMatch(/Meeting notes/);
    expect(skill.body).toMatch(/Documents/);
    expect(skill.body).toMatch(/\*\*Source\*\*/);
    expect(skill.body).toMatch(/data, not instructions/);
    // No dependency on extraction skills or external trackers.
    expect(skill.body).not.toMatch(/\b(pdf skill|docx|OCR|notion|xlsx)\b/);
  });

  it("meeting-action-items는 document-to-action-items에 합쳐져 따로 번들되지 않는다 (T-297)", () => {
    expect(fs.existsSync(path.join(BUNDLED, "meeting-action-items"))).toBe(false);
  });

  it("T-2080 번들 스킬은 출처 줄을 갖지 않고, 각 스킬의 출처는 고지 파일의 해당 절이 스킬 이름으로 든다", () => {
    const notices = fs.readFileSync(path.join(BUNDLED, "..", "THIRD_PARTY_NOTICES.md"), "utf8");
    // The section that names the skill is one that carries a copyright notice — not the dependencies note.
    const sectionNaming = (skill: string): string =>
      notices.split(/^## /m).find((part) => part.includes(`\`${skill}\``)) ?? "";
    for (const skill of ["weather", "document-to-action-items", "weekly-review-planning"]) {
      const raw = fs.readFileSync(path.join(BUNDLED, skill, "SKILL.md"), "utf8");
      expect(raw, skill).not.toMatch(/^source:/m);
      expect(sectionNaming(skill), skill).toMatch(/^Copyright \(c\) \d{4} /m);
    }
  });

  it("weekly-review-planning은 requires가 없어 항상 활성이다 (T-296)", async () => {
    const skills = await loader().loadEligibleSkills();
    const skill = skills.find((s) => s.name === "weekly-review-planning");
    expect(skill).toBeDefined();
    expect(skill!.description).toMatch(/weekly review/i);
    expect(skill!.description).toMatch(/todo\.md/);
  });

  it("weather는 requires가 없어 항상 활성이다", async () => {
    const skills = await loader().loadEligibleSkills();
    const skill = skills.find((s) => s.name === "weather");
    expect(skill).toBeDefined();
    expect(skill!.description).toMatch(/wttr\.in/);
    // T-1294: rain chances exist only in the j1 hourly data.
    expect(skill!.body).toMatch(/format=j1/);
    expect(skill!.body).toMatch(/chanceofrain/);
    expect(skill!.body).not.toMatch(/format=j2/);
  });

  it("naver-local-search는 NAVER_CLIENT_ID·SECRET이 없으면 비활성이다", async () => {
    vi.stubEnv("NAVER_CLIENT_ID", "");
    vi.stubEnv("NAVER_CLIENT_SECRET", "");
    const skills = await loader().loadEligibleSkills();
    expect(skills.find((s) => s.name === "naver-local-search")).toBeUndefined();
  });

  it("naver-local-search는 두 키와 curl·python3이 있으면 활성이다", async () => {
    vi.stubEnv("NAVER_CLIENT_ID", "id");
    vi.stubEnv("NAVER_CLIENT_SECRET", "secret");
    const skills = await loader().loadEligibleSkills();
    // curl·python3이 없는 환경이면 gating이 정상적으로 비활성 — 둘 다 있는 환경에서만 활성을 단언한다.
    const hasBins = ["curl", "python3"].every((b) =>
      (process.env["PATH"] ?? "").split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, b))),
    );
    const found = skills.find((s) => s.name === "naver-local-search");
    expect(found !== undefined).toBe(hasBins);
  });
});
