/**
 * 허용된 Telegram 그룹에서 닫힌 구역의 **배선** — 공용 구역·`/tmp`·`$TMPDIR`·자기 공유 폴더·사용자 프로필이 승인 버튼 없이 거부되고
 * 내용이 새지 않으며, 사용자 스킬은 읽힌다(명세 PM-16~PM-20·PM-23, 통합 TC-PM-18-2 의 기대값 줄).
 *
 * 글은 가짜 Bot API 로 실제 어댑터에 들어간다. 대본은 그 세션에 없는 도구도 이름으로 부른다 — 그때는 "그런 도구가 없다" 로 끝난다. "거부됐다" 는 같은 기동의 소유자 1:1 이
 * 같은 자리를 묻지 않고 읽고 쓰는 것과 함께만 본다. 실제 그룹방에서 모델이 하는 말은 통합 TC 의 몫이다.
 *
 * 임시 구역은 봉인을 품은 뿌리를 뺀다 — 그래서 데이터 폴더를 `/tmp`·이 기동의 `$TMPDIR` 밖에 둔다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { failureOf, type Frame } from "../helpers/gateway-boot.js";
import { approvalRequests, logsOf, systemOf, type MessagesRequest, type ToolCall } from "../helpers/scripted-gateway.js";
import { cleanupDir, makeTempDirOutsideTmp } from "../helpers/temp-dir.js";
import { DM, inGroup, MODEL_REPLY, OWNER, telegramKey, useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();
const GROUP = -1002198;
const SHARED_MARKER = "SHARED-MARKER-61fa";
const TEMP_MARKER = "TEMP-MARKER-0b7d";
const SKILL_MARKER = "SKILL-MARKER-94ce";
const ZONE_MARKER = "Asia/Seoul-ZONE-MARKER";
/** 묶지 않은 대화가 가는 기본 프로젝트 — 그룹도 소유자 1:1 도 여기다(그룹에서는 `/project` 로 옮길 수 없다). */
const HOME_PROJECT = "daily";
/** 공용 구역에 파일을 내놓은 다른 프로젝트. */
const OTHER = "harvest";

const read = (file: string): ToolCall => ({ name: "read_file", input: { path: file } });
const hidden = (name: string, input: Record<string, unknown>): ToolCall => ({ name, input, evenIfHidden: true });
const write = (file: string): ToolCall => hidden("write_file", { path: file, content: "hello" });
const lastResult = (requests: readonly MessagesRequest[]): string => JSON.stringify(requests.at(-1)?.messages.at(-1));

async function launchGroup() {
  const outer = makeTempDirOutsideTmp("sponge-group-zones-");
  gw.cleanups.push(() => cleanupDir(outer));
  const bootRoot = path.join(outer, "boot");
  const tmpdir = path.join(outer, "tmpdir");
  for (const dir of [bootRoot, tmpdir]) fs.mkdirSync(dir);
  vi.stubEnv("TMPDIR", bootRoot);
  const probe = fs.mkdtempSync("/tmp/sponge-pm23-");
  gw.cleanups.push(() => cleanupDir(probe));

  const t = await gw.launchTelegram({
    telegram: { allowedChatIds: [GROUP] },
    prepare: () => {
      // The boundary log collapses the home, so the data folder sits under it as in a real install.
      vi.stubEnv("HOME", path.dirname(process.env["SPONGE_DATA_DIR"]!));
      vi.stubEnv("TMPDIR", tmpdir);
    },
  });
  const layout = dataLayout(t.app.dataDir);
  for (const name of [HOME_PROJECT, OTHER]) {
    expect(failureOf(await t.client.request("project.new", { name }))).toBeUndefined();
  }

  const files = {
    shared: path.join(layout.projectShared(OTHER), "summary", "a.md"),
    skill: path.join(layout.userSkillsDir, "probe", "SKILL.md"),
    profile: layout.userProfileFile,
  };
  for (const [file, content] of [
    [files.shared, SHARED_MARKER],
    [files.skill, `---\nname: probe\ndescription: probe\n---\n\n${SKILL_MARKER}\n`],
    [files.profile, `# User\n\n- Timezone: ${ZONE_MARKER}\n`],
  ] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  let turns = 0;
  /** 한 사람이 글을 보내 대본의 호출 하나를 부르게 하고, 그 run 이 모델에 보낸 요청을 돌려준다. */
  const turn = async (who: typeof DM, call?: ToolCall): Promise<MessagesRequest[]> => {
    const before = gw.requests().length;
    if (call) gw.queue([call]);
    await t.say(who, "해 줘");
    turns += 1;
    await t.untilFinalized(turns);
    expect(gw.pending(), "대본의 호출이 나갔다").toEqual([]);
    return gw.requests().slice(before);
  };
  const member = inGroup(GROUP, OWNER);
  const groupKey = telegramKey(GROUP, HOME_PROJECT);
  /** 그룹 턴 하나 — 승인을 묻지 않았고 그룹으로 나간 글에 버튼이 없다. */
  const groupTurn = async (call?: ToolCall): Promise<MessagesRequest[]> => {
    const requests = await turn(member, call);
    const label = JSON.stringify(call?.input ?? {});
    expect(logsOf(t.app, "agent.run.accepted").at(-1)!["sessionKey"], label).toBe(groupKey);
    expect(approvalRequests(t.app, t.client), label).toEqual([]);
    const withButtons = [...t.api.payloads("sendMessage"), ...t.api.payloads("editMessageText")].filter(
      (payload) => payload["chat_id"] === GROUP && JSON.stringify(payload["reply_markup"] ?? "").includes("callback_data"),
    );
    expect(withButtons, label).toEqual([]);
    return requests;
  };
  const inspect = async (sessionKey: string): Promise<string[]> => {
    const response = await t.client.request("context.inspect", { sessionKey });
    expect(failureOf(response), "context.inspect").toBeUndefined();
    return ((response["payload"] as Frame)["sections"] as Array<{ id: string }>).map((section) => section.id);
  };
  /** 그 세션에 없는 도구를 부르면 정책까지 가지 않고 끝난다. */
  const expectNoSuchTool = (requests: readonly MessagesRequest[], name: string): void => {
    expect((requests[0]!.tools ?? []).map((tool) => tool.name)).not.toContain(name);
    expect(lastResult(requests)).toContain(`unknown tool \\"${name}\\"`);
    expect(logsOf(t.app, "tool.unknown").at(-1)!["tool"]).toBe(name);
  };
  return { t, layout, files, probe, tmpdir, turn, groupTurn, inspect, expectNoSuchTool, groupKey };
}

describe("허용 그룹에서 닫힌 구역 (PM-16~PM-20·PM-23)", () => {
  it("PM-18 PM-06 공용 구역은 파일도 목록도 버튼 없이 거부되고 다른 프로젝트의 이름·내용이 새지 않는다 — 사용자 스킬은 읽힌다", async () => {
    const { t, layout, files, turn, groupTurn } = await launchGroup();
    // Positive barrier: the owner's own 1:1 conversation is told of the zone and reads the same file, unasked.
    const owner = await turn(DM, read(files.shared));
    expect(lastResult(owner)).toContain(SHARED_MARKER);
    const zoneWords = ["## Shared zone", "<shared_projects", OTHER];
    for (const present of zoneWords) expect(systemOf(owner[0]), present).toContain(present);

    const denied = () => logsOf(t.app, "path_boundary.denied").filter((entry) => entry["rule"] === "third-party-shared");
    const readShared = await groupTurn(read(files.shared));
    expect(lastResult(readShared)).toContain(MODEL_COPY.deny.approval.thirdPartyOutside);
    expect(JSON.stringify(readShared)).not.toContain(SHARED_MARKER);
    expect(denied()).toHaveLength(1);
    expect(denied()[0]!["targets"]).toEqual([`~/${path.relative(path.dirname(t.app.dataDir), files.shared)}`]);

    const listed = await groupTurn({ name: "glob", input: { path: layout.sharedDir, pattern: "**" } });
    expect(lastResult(listed)).toContain(MODEL_COPY.deny.approval.thirdPartyOutside);
    expect(lastResult(listed)).not.toContain(OTHER);
    expect(denied()).toHaveLength(2);

    for (const absent of zoneWords) expect(systemOf(readShared[0]), absent).not.toContain(absent);

    expect(lastResult(await groupTurn(read(files.skill)))).toContain(SKILL_MARKER);
    expect(t.sent({ chatId: GROUP }).filter((text) => text === MODEL_REPLY).length).toBeGreaterThanOrEqual(3);
    expect(t.everythingTo(GROUP).join("\n")).not.toContain(SHARED_MARKER);
    t.expectIdle("A");
  });

  it("PM-20 PM-17 그룹에는 프로필 도구도 프로필 내용도 없고, 이름으로 불러도 파일이 그대로다", async () => {
    const { t, files, turn, groupTurn, inspect, expectNoSuchTool, groupKey } = await launchGroup();
    const before = fs.readFileSync(files.profile, "utf-8");
    // Positive barrier: the owner's 1:1 conversation is given the profile.
    expect(systemOf((await turn(DM))[0])).toContain(ZONE_MARKER);
    expect(await inspect(telegramKey(OWNER, HOME_PROJECT))).toContain("userProfile");

    const requests = await groupTurn(hidden("user_profile_update", { section: "How to address me", lines: ["그룹"] }));
    expectNoSuchTool(requests, "user_profile_update");
    expect(JSON.stringify(requests)).not.toContain(ZONE_MARKER);
    const profileRead = await groupTurn(read(files.profile));
    expect(lastResult(profileRead)).toContain(MODEL_COPY.deny.approval.personalRead);
    expect(JSON.stringify(profileRead)).not.toContain(ZONE_MARKER);
    const parts = await inspect(groupKey);
    expect(parts).toContain("runtimePrompt");
    expect(parts).not.toContain("userProfile");
    expect(fs.readFileSync(files.profile, "utf-8")).toBe(before);
    t.expectIdle("B");
  });

  it("PM-23 PM-19 PM-16 `/tmp`·`$TMPDIR` 읽기·쓰기와 자기 공유 폴더 쓰기가 버튼 없이 거부된다 — 소유자 1:1 은 같은 두 임시 폴더를 묻지 않고 읽고 쓴다", async () => {
    const { t, layout, probe, tmpdir, turn, groupTurn, expectNoSuchTool } = await launchGroup();
    const own = path.join(layout.projectShared(HOME_PROJECT), "from-group.md");
    for (const zone of [probe, tmpdir]) {
      const existing = path.join(zone, "a.py");
      fs.writeFileSync(existing, TEMP_MARKER);
      // Positive barrier: this very folder is an open temporary zone for the owner.
      expect(lastResult(await turn(DM, read(existing))), zone).toContain(TEMP_MARKER);
      await turn(DM, { name: "write_file", input: { path: path.join(zone, "owner.txt"), content: "ok" } });
      expect(fs.readFileSync(path.join(zone, "owner.txt"), "utf-8"), zone).toBe("ok");
      expect(approvalRequests(t.app, t.client), zone).toEqual([]);

      const seen = await groupTurn(read(existing));
      expect(lastResult(seen), zone).toContain(MODEL_COPY.deny.approval.thirdPartyOutside);
      expect(JSON.stringify(seen), zone).not.toContain(TEMP_MARKER);
      expectNoSuchTool(await groupTurn(write(path.join(zone, "g.txt"))), "write_file");
      expect(fs.existsSync(path.join(zone, "g.txt")), zone).toBe(false);
    }
    expectNoSuchTool(await groupTurn(write(own)), "write_file");
    expect(fs.existsSync(own)).toBe(false);
    expect(t.everythingTo(GROUP).join("\n")).not.toContain(TEMP_MARKER);
    t.expectIdle("C");
  });
});
