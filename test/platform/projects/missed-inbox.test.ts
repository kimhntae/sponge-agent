import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNewerParse } from "../../../src/contracts/persisted-format.js";
import { missedNotificationsFormat } from "../../../src/contracts/projects/missed-inbox-file.js";
import { MissedInbox } from "../../../src/platform/projects/missed-inbox.js";
import { createMissedDelivery } from "../../../src/app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../src/core/concurrency/command-lane.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { MissedNotification } from "../../../src/contracts/gateway/missed-notifications.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";
import fs from "node:fs";

let root: string;
let logger: InMemoryStructuredLogger;
let inbox: MissedInbox;

/** 보관함 파일 — 프로젝트 폴더(`root/<id>`)가 아니라 상태 폴더(`root/state/<id>`)에 둔다. */
const inboxFile = (id: string): string => path.join(root, "state", id, "missed-notifications.json");
const takenFile = (id: string): string => `${inboxFile(id)}.taken`;
const NOW = 1_700_000_000_000;

/** A fresh instance over the same folders — what a restart sees. */
const makeInbox = (): MissedInbox =>
  new MissedInbox({ projectDir: (id) => path.join(root, id), inboxFile, takenFile, logger, now: () => NOW });

const note = (n: number, kind: MissedNotification["kind"] = "cronResult"): MissedNotification => ({
  kind,
  sessionKey: "project:p1:cli:main",
  text: `n${n}`,
  ts: n,
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sponge-missed-"));
  mkdirSync(path.join(root, "p1"));
  mkdirSync(path.join(root, "p2"));
  mkdirSync(path.join(root, "state", "p1"), { recursive: true });
  logger = new InMemoryStructuredLogger();
  inbox = makeInbox();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("MissedInbox — 더 새 빌드가 쓴 파일 (T-1542)", () => {
  const copies = (): string[] => readdirSync(path.dirname(inboxFile("p1"))).filter((f) => f.includes(".corrupt-"));

  it.each([
    ["보관함", () => inboxFile("p1")],
    ["건네는 중 파일", () => takenFile("p1")],
  ])("T-1542 %s 에 모르는 칸이 있으면 take·append·recoverTaken 이 아무것도 옮기거나 쓰지 않는다", (_label, fileOf) => {
    writeFileSync(fileOf(), JSON.stringify({ items: [note(1)], dropped: 0, futureField: 1 }));
    const before = readFileSync(fileOf(), "utf-8");
    const files = readdirSync(path.dirname(inboxFile("p1"))).sort();
    expect(inbox.take("p1")).toBeUndefined();
    expect(inbox.recoverTaken("p1")).toBe(false);
    if (fileOf() === inboxFile("p1")) expect(inbox.append("p1", note(2))).toBe(false);
    expect(readFileSync(fileOf(), "utf-8")).toBe(before);
    expect(readdirSync(path.dirname(inboxFile("p1"))).sort()).toEqual(files);
    expect(copies()).toEqual([]);
  });

  it("T-1627 MI-V-1 version 2 에 모르는 알림 kind 가 있어도 깨짐으로 옮기지 않는다 — 읽기 전용", () => {
    const raw = JSON.stringify({ version: 2, items: [note(1), { ...note(2), kind: "futureKind" }], dropped: 0 });
    writeFileSync(inboxFile("p1"), raw);
    expect(inbox.take("p1")).toBeUndefined();
    expect(inbox.append("p1", note(3))).toBe(false);
    expect(readFileSync(inboxFile("p1"), "utf-8")).toBe(raw);
    expect(copies()).toEqual([]);
  });

  it("T-1627 MI-V-2 version 없음·version 1 은 지금처럼 읽고, 넘기는 값에 version 이 없다 — 쓸 때도 version 을 쓰지 않는다", () => {
    for (const version of [undefined, 1]) {
      writeFileSync(inboxFile("p1"), JSON.stringify({ ...(version !== undefined ? { version } : {}), items: [note(1)], dropped: 0 }));
      const handed = inbox.take("p1");
      expect(handed?.items).toEqual([note(1)]);
      expect(handed).not.toHaveProperty("version");
      inbox.confirmTaken("p1");
    }
    writeFileSync(inboxFile("p1"), JSON.stringify({ version: 1, items: [], dropped: 0 }));
    expect(inbox.append("p1", note(4))).toBe(true);
    expect(JSON.parse(readFileSync(inboxFile("p1"), "utf-8"))).not.toHaveProperty("version");
  });
});

describe("MissedInbox", () => {
  it("쌓은 순서대로 take가 돌려주고 파일을 비운다 (R2-4·R2-7)", () => {
    expect(inbox.append("p1", note(1))).toBe(true);
    expect(inbox.append("p1", note(2, "securityAlert"))).toBe(true);
    expect(existsSync(inboxFile("p1"))).toBe(true);

    expect(inbox.take("p1")).toEqual({ items: [note(1), note(2, "securityAlert")], dropped: 0 });
    expect(existsSync(inboxFile("p1"))).toBe(false);
    inbox.confirmTaken("p1");
    expect(inbox.take("p1")).toBeUndefined();
  });

  it("T-235 N3 이전 종류와 알림(notice)이 섞인 파일을 순서·종류 그대로 꺼내고 비운다", () => {
    const items = [note(1, "cronResult"), note(2, "notice"), note(3, "securityAlert")];
    writeFileSync(inboxFile("p1"), JSON.stringify({ items, dropped: 0 }));
    expect(inbox.take("p1")).toEqual({ items, dropped: 0 });
    inbox.confirmTaken("p1");
    expect(inbox.take("p1")).toBeUndefined();
    expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
  });

  it("21건째에서 가장 오래된 것이 밀리고 dropped가 센다 (R2-5)", () => {
    for (let i = 1; i <= 21; i++) inbox.append("p1", note(i));
    const taken = inbox.take("p1");
    expect(taken?.items).toHaveLength(20);
    expect(taken?.items[0]?.text).toBe("n2");
    expect(taken?.items[19]?.text).toBe("n21");
    expect(taken?.dropped).toBe(1);
  });

  it("dropped는 take 사이에서 누적되지 않고 take로 초기화된다", () => {
    for (let i = 1; i <= 23; i++) inbox.append("p1", note(i));
    expect(inbox.take("p1")?.dropped).toBe(3);
    inbox.confirmTaken("p1");
    inbox.append("p1", note(99));
    expect(inbox.take("p1")).toEqual({ items: [note(99)], dropped: 0 });
  });

  it("프로젝트끼리 격리된다 (R2-9)", () => {
    inbox.append("p1", note(1));
    expect(inbox.take("p2")).toBeUndefined();
    expect(inbox.take("p1")?.items).toHaveLength(1);
  });

  it("프로젝트 디렉토리가 없으면 쓰지 않고 되살리지 않는다", () => {
    expect(inbox.append("gone", note(1))).toBe(false);
    expect(existsSync(path.join(root, "gone"))).toBe(false);
    expect(inbox.take("gone")).toBeUndefined();
  });

  it("WM-02 상태 폴더에 보관함만 남은 프로젝트는 되살아나지 않는다 — 있는가의 기준은 프로젝트 폴더다", () => {
    mkdirSync(path.join(root, "state", "gone"), { recursive: true });
    expect(inbox.append("gone", note(1))).toBe(false);
    expect(existsSync(path.join(root, "gone"))).toBe(false);
    expect(existsSync(inboxFile("gone"))).toBe(false);
  });

  it("WM-02 보관함은 프로젝트 폴더 안에 파일을 만들지 않는다", () => {
    inbox.append("p1", note(1));
    expect(readdirSync(path.join(root, "p1"))).toEqual([]);
  });

  it("손상된 파일은 throw 없이 비어 있는 상태로 복구하고 warn을 남긴다", () => {
    writeFileSync(inboxFile("p1"), "{not json", "utf-8");
    expect(inbox.append("p1", note(1))).toBe(true);
    // T-1317: the moved-aside file comes with the items as a finding.
    expect(inbox.take("p1")).toEqual({
      items: [note(1)],
      dropped: 0,
      damage: [{ kind: "corrupt", ts: NOW, backupPath: `${inboxFile("p1")}.corrupt-${NOW}` }],
    });
    expect(logger.snapshot().some((e) => e.event === "missed_inbox.corrupt" && e.level === "warn")).toBe(true);
  });

  it("T-858 putBack 은 꺼냈던 것을 앞에 되넣고 그사이 새 항목은 뒤에 남기며 dropped 를 더한다", () => {
    inbox.append("p1", note(1));
    inbox.append("p1", note(2));
    const taken = inbox.take("p1")!;
    inbox.append("p1", note(3));
    expect(inbox.putBack("p1", { ...taken, dropped: 2 })).toBe(true);
    expect(inbox.take("p1")).toEqual({ items: [note(1), note(2), note(3)], dropped: 2 });
  });

  it("T-858 putBack 도 상한을 넘으면 오래된 것부터 밀려나 dropped 에 센다", () => {
    for (let i = 1; i <= 20; i++) inbox.append("p1", note(i));
    const taken = inbox.take("p1")!;
    inbox.append("p1", note(21));
    inbox.append("p1", note(22));
    inbox.putBack("p1", taken);
    const after = inbox.take("p1");
    expect(after?.items).toHaveLength(20);
    expect(after?.items[0]?.text).toBe("n3");
    expect(after?.items[19]?.text).toBe("n22");
    expect(after?.dropped).toBe(2);
  });

  it("T-858 putBack 은 빈 보관함에도 그대로 되넣고, 프로젝트 폴더가 없으면 쓰지 않고 false", () => {
    expect(inbox.putBack("p1", { items: [note(1)], dropped: 0 })).toBe(true);
    expect(inbox.take("p1")).toEqual({ items: [note(1)], dropped: 0 });
    expect(inbox.putBack("gone", { items: [note(1)], dropped: 0 })).toBe(false);
    expect(existsSync(path.join(root, "gone"))).toBe(false);
    expect(existsSync(inboxFile("gone"))).toBe(false);
  });

  it("스키마에 안 맞는 파일도 같은 방식으로 복구한다", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [{ bogus: 1 }] }), "utf-8");
    // T-1317: what it held is reported as a finding (one item could be counted).
    expect(inbox.take("p1")).toEqual({
      items: [],
      dropped: 0,
      damage: [{ kind: "corrupt", ts: NOW, backupPath: `${inboxFile("p1")}.corrupt-${NOW}`, lost: 1 }],
    });
    expect(logger.snapshot().some((e) => e.event === "missed_inbox.corrupt")).toBe(true);
  });
});

describe("MissedInbox — 전달 확인과 손상 (T-1229)", () => {
  it("MI-T1 take 는 원 파일을 .taken 으로 옮기고 같은 항목을 돌려준다", () => {
    inbox.append("p1", note(1));
    expect(inbox.take("p1")).toEqual({ items: [note(1)], dropped: 0 });
    expect(existsSync(inboxFile("p1"))).toBe(false);
    expect(JSON.parse(readFileSync(takenFile("p1"), "utf-8"))).toEqual({ items: [note(1)], dropped: 0 });
  });

  it("MI-T2 확인 전에 재기동하면 recoverTaken 이 되돌리고 다음 take 가 같은 항목을 준다", () => {
    inbox.append("p1", note(1));
    inbox.take("p1");
    const restarted = makeInbox();
    expect(restarted.recoverTaken("p1")).toBe(true);
    expect(existsSync(takenFile("p1"))).toBe(false);
    expect(restarted.take("p1")).toEqual({ items: [note(1)], dropped: 0 });
  });

  it("MI-T3 putBack 은 원 파일로 돌려놓고 .taken 을 지운다", () => {
    inbox.append("p1", note(1));
    const taken = inbox.take("p1")!;
    expect(inbox.putBack("p1", taken)).toBe(true);
    expect(existsSync(takenFile("p1"))).toBe(false);
    expect(JSON.parse(readFileSync(inboxFile("p1"), "utf-8"))).toEqual({ items: [note(1)], dropped: 0 });
  });

  it("MI-T4 confirmTaken 뒤에는 재기동해도 다시 전달하지 않는다", () => {
    inbox.append("p1", note(1));
    inbox.take("p1");
    inbox.confirmTaken("p1");
    expect(existsSync(takenFile("p1"))).toBe(false);
    const restarted = makeInbox();
    expect(restarted.recoverTaken("p1")).toBe(false);
    expect(restarted.take("p1")).toBeUndefined();
  });

  it("MI-T5 확인 안 된 앞 take 가 남아 있으면 앞 것 먼저·새 것 뒤로 한 번씩 넘기고, 확인 뒤 둘 다 없다", () => {
    inbox.append("p1", note(1));
    inbox.take("p1");
    inbox.append("p1", note(2));
    expect(inbox.take("p1")).toEqual({ items: [note(1), note(2)], dropped: 0 });
    expect(existsSync(inboxFile("p1"))).toBe(false);
    inbox.confirmTaken("p1");
    expect(inbox.take("p1")).toBeUndefined();
  });

  it("MI-T6 recoverTaken 은 남은 .taken 을 원 파일 앞에 붙인다 — [a, b]", () => {
    writeFileSync(takenFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(2)], dropped: 0 }));
    expect(inbox.recoverTaken("p1")).toBe(true);
    expect(JSON.parse(readFileSync(inboxFile("p1"), "utf-8"))).toEqual({ items: [note(1), note(2)], dropped: 0 });
    expect(existsSync(takenFile("p1"))).toBe(false);
  });

  it("MI-T7 .taken 이 없으면 recoverTaken 은 파일을 만들지 않고, 상한을 넘으면 밀린 수가 dropped 에 남는다", () => {
    expect(inbox.recoverTaken("p1")).toBe(false);
    expect(readdirSync(path.join(root, "state", "p1"))).toEqual([]);
    const many = Array.from({ length: 15 }, (_, i) => note(i + 1));
    writeFileSync(takenFile("p1"), JSON.stringify({ items: many, dropped: 1 }));
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: many.map((n) => ({ ...n, ts: n.ts + 100 })), dropped: 0 }));
    inbox.recoverTaken("p1");
    const merged = JSON.parse(readFileSync(inboxFile("p1"), "utf-8")) as { items: unknown[]; dropped: number };
    expect(merged.items).toHaveLength(20);
    expect(merged.items.length + merged.dropped).toBe(31);
  });

  it("MI-C1 깨진 원 파일에서 take 는 손상 표지만 넘기고(T-1317) 원본 바이트 그대로 격리한다", () => {
    writeFileSync(inboxFile("p1"), "{not json", "utf-8");
    expect(inbox.take("p1")).toEqual({
      items: [],
      dropped: 0,
      damage: [{ kind: "corrupt", ts: NOW, backupPath: `${inboxFile("p1")}.corrupt-${NOW}` }],
    });
    expect(existsSync(inboxFile("p1"))).toBe(false);
    expect(readFileSync(`${inboxFile("p1")}.corrupt-${NOW}`, "utf-8")).toBe("{not json");
  });

  it("MI-C2 깨진 파일에 append 하면 격리 후 새 항목 1개만 쓴다 — 덮어써 지우지 않는다", () => {
    writeFileSync(inboxFile("p1"), "{not json", "utf-8");
    expect(inbox.append("p1", note(1))).toBe(true);
    expect(readFileSync(`${inboxFile("p1")}.corrupt-${NOW}`, "utf-8")).toBe("{not json");
    // T-1317: the finding is written ahead of the new item.
    expect(JSON.parse(readFileSync(inboxFile("p1"), "utf-8"))).toEqual({
      items: [note(1)],
      dropped: 0,
      damage: [{ kind: "corrupt", ts: NOW, backupPath: `${inboxFile("p1")}.corrupt-${NOW}` }],
    });
  });

  it.skipIf(process.getuid?.() === 0)("MI-C3 읽을 수 없는 원 파일에는 쓰지 않는다 — append false, 원본 그대로", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    const before = readFileSync(inboxFile("p1"), "utf-8");
    chmodSync(inboxFile("p1"), 0o000);
    try {
      expect(inbox.append("p1", note(2))).toBe(false);
      expect(logger.snapshot().some((e) => e.event === "missed_inbox.write_refused")).toBe(true);
    } finally {
      chmodSync(inboxFile("p1"), 0o600);
    }
    expect(readFileSync(inboxFile("p1"), "utf-8")).toBe(before);
    expect(readdirSync(path.join(root, "state", "p1")).filter((n) => n.includes(".corrupt-"))).toEqual([]);
  });
});

describe("MissedInbox — 보관함 손상 표지 (T-1317)", () => {
  /** A clock that moves, so two moves aside in one test get different copy names. */
  let clock: number;
  const ticking = (): MissedInbox =>
    new MissedInbox({ projectDir: (id) => path.join(root, id), inboxFile, takenFile, logger, now: () => ++clock });
  const corruptCopies = (): string[] =>
    readdirSync(path.join(root, "state", "p1")).filter((n) => n.includes(".corrupt-"));
  beforeEach(() => {
    clock = NOW;
  });

  it("DM-I1 스키마 위반 보관함 → 첫 take 에 corrupt 표지 하나(lost 3, 사본 존재), 확인 뒤 다음 take 에는 없다", () => {
    const box = ticking();
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1), note(2), note(3)], dropped: "bad" }));
    const first = box.take("p1");
    expect(first?.items).toEqual([]);
    expect(first?.damage).toHaveLength(1);
    const finding = first?.damage?.[0];
    expect(finding).toMatchObject({ kind: "corrupt", lost: 3 });
    expect(finding?.kind === "corrupt" && existsSync(finding.backupPath)).toBe(true);
    expect(logger.snapshot().some((e) => e.event === "missed_inbox.corrupt")).toBe(true);
    box.confirmTaken("p1");
    expect(box.take("p1")).toBeUndefined();
  });

  it("DM-I2 JSON 이 아니거나 items 가 배열이 아니면 lost 칸 없이 backupPath 만", () => {
    const box = ticking();
    writeFileSync(inboxFile("p1"), "{{not json");
    const a = box.take("p1")?.damage?.[0];
    expect(a?.kind).toBe("corrupt");
    expect(a).not.toHaveProperty("lost");
    expect(a?.kind === "corrupt" && existsSync(a.backupPath)).toBe(true);
    box.confirmTaken("p1");
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: "x", dropped: 0 }));
    const b = box.take("p1")?.damage?.[0];
    expect(b?.kind).toBe("corrupt");
    expect(b).not.toHaveProperty("lost");
  });

  it("DM-I3 putBack 하면 같은 표지가 다음 take 에 한 번 더(중복 없이), 확인 뒤에는 없다", () => {
    const box = ticking();
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1), note(2), note(3)], dropped: "bad" }));
    const first = box.take("p1")!;
    expect(box.putBack("p1", first)).toBe(true);
    const second = box.take("p1");
    expect(second?.damage).toEqual(first.damage);
    box.confirmTaken("p1");
    expect(box.take("p1")).toBeUndefined();
  });

  it("DM-I4 확인 전에 죽으면 재기동의 recoverTaken 뒤 take 에 표지가 다시 있다", () => {
    writeFileSync(inboxFile("p1"), "{not json");
    const first = ticking().take("p1")!;
    const restarted = ticking();
    expect(restarted.recoverTaken("p1")).toBe(true);
    expect(restarted.take("p1")?.damage).toEqual(first.damage);
  });

  it("DM-I5 깨진 보관함 위 append — 새 항목과 표지가 함께, 확인 뒤 다음 take 에는 없다", () => {
    const box = ticking();
    writeFileSync(inboxFile("p1"), "{not json");
    expect(box.append("p1", note(1))).toBe(true);
    const first = box.take("p1");
    expect(first?.items).toEqual([note(1)]);
    expect(first?.damage).toHaveLength(1);
    const finding = first?.damage?.[0];
    expect(finding?.kind === "corrupt" && existsSync(finding.backupPath)).toBe(true);
    box.confirmTaken("p1");
    expect(box.take("p1")).toBeUndefined();
  });

  it("DM-I6 깨진 taken 파일 — recoverTaken·take 가 그 표지를 넘기고, 확인 뒤에는 없다", () => {
    const box = ticking();
    writeFileSync(takenFile("p1"), "{not json");
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    expect(box.recoverTaken("p1")).toBe(true);
    const handed = box.take("p1");
    expect(handed?.items).toEqual([note(1)]);
    expect(handed?.damage).toHaveLength(1);
    const finding = handed?.damage?.[0];
    expect(finding?.kind === "corrupt" && finding.backupPath.startsWith(`${takenFile("p1")}.corrupt-`)).toBe(true);
    expect(finding?.kind === "corrupt" && existsSync(finding.backupPath)).toBe(true);
    box.confirmTaken("p1");
    expect(box.take("p1")).toBeUndefined();

    // Found by take itself (no restart in between): the same finding.
    writeFileSync(takenFile("p1"), "{not json");
    const direct = box.take("p1");
    expect(direct?.damage).toHaveLength(1);
    box.confirmTaken("p1");
    expect(box.take("p1")).toBeUndefined();
  });

  it("DM-I7 take 뒤 보관함이 깨진 채 putBack — 처음 표지 + putBack 이 옮긴 손상, 항목도 그대로", () => {
    const box = ticking();
    writeFileSync(inboxFile("p1"), "{not json");
    box.append("p1", note(1));
    const taken = box.take("p1")!;
    writeFileSync(inboxFile("p1"), "{broken again");
    expect(box.putBack("p1", taken)).toBe(true);
    const next = box.take("p1");
    expect(next?.items).toEqual([note(1)]);
    expect(next?.damage).toHaveLength(2);
    expect(corruptCopies()).toHaveLength(2);
  });

  it.skipIf(process.getuid?.() === 0)("DM-I8 읽을 수 없는 보관함 — 기동마다 한 번", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    chmodSync(inboxFile("p1"), 0o000);
    try {
      const box = ticking();
      const first = box.take("p1");
      expect(first?.damage).toEqual([{ kind: "unreadable", ts: expect.any(Number) }]);
      expect(logger.snapshot().some((e) => e.event === "missed_inbox.unreadable")).toBe(true);
      box.confirmTaken("p1");
      expect(box.take("p1")?.damage ?? []).not.toContainEqual(expect.objectContaining({ kind: "unreadable" }));
      const restarted = ticking();
      expect(restarted.take("p1")?.damage).toEqual([{ kind: "unreadable", ts: expect.any(Number) }]);
    } finally {
      chmodSync(inboxFile("p1"), 0o600);
    }
  });

  it.skipIf(process.getuid?.() === 0)("DM-I9 읽기 불가에서 putBack 뒤 take — unreadable 은 하나로, 확인 전이라 다시", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    chmodSync(inboxFile("p1"), 0o000);
    try {
      const box = ticking();
      const first = box.take("p1")!;
      box.putBack("p1", first);
      const second = box.take("p1");
      expect((second?.damage ?? []).filter((d) => d.kind === "unreadable")).toHaveLength(1);
    } finally {
      chmodSync(inboxFile("p1"), 0o600);
    }
  });

  it("DM-I10 표지만 넘길 때 taken 자리를 쓸 수 없어도 take 는 던지지 않고 표지를 넘기며 로그를 남긴다", () => {
    const box = ticking();
    writeFileSync(inboxFile("p1"), "{not json");
    // A folder in the taken file's place: reading it is "unreadable", writing it fails.
    mkdirSync(takenFile("p1"));
    let handed: ReturnType<MissedInbox["take"]>;
    expect(() => {
      handed = box.take("p1");
    }).not.toThrow();
    expect(handed!.damage?.some((d) => d.kind === "corrupt")).toBe(true);
    expect(logger.snapshot().some((e) => e.event === "missed_inbox.damage_unsaved")).toBe(true);
  });

  it("DM-I11 손상 없는 흐름은 damage 키가 없다", () => {
    const box = ticking();
    box.append("p1", note(1));
    const handed = box.take("p1");
    expect(handed).toEqual({ items: [note(1)], dropped: 0 });
    expect(handed).not.toHaveProperty("damage");
    box.confirmTaken("p1");
    expect(box.take("p1")).toBeUndefined();
  });

  it("DM-I12 옛 모양 파일은 손상 없이 그대로 — 사본도 corrupt 로그도 없다", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1), note(2)], dropped: 1 }));
    const handed = ticking().take("p1");
    expect(handed).toEqual({ items: [note(1), note(2)], dropped: 1 });
    expect(corruptCopies()).toEqual([]);
    expect(logger.snapshot().some((e) => e.event === "missed_inbox.corrupt")).toBe(false);
  });
});

describe("표지 없는 지금 놓친 알림함은 정상이다 (T-1766)", () => {
  it("T-1766 RG-5 표지 없는 지금 모양", () => {
    const raw = { items: [note(1)], dropped: 0 };
    const read = missedNotificationsFormat.parse(raw);
    expect(read).toStrictEqual({ ok: true, value: raw });
    expect(isNewerParse(read)).toBe(false);
  });
});

describe("MissedInbox — 쓰기 실패 수 (T-1824)", () => {
  it("SN-S4 성공한 쓰기는 세지 않고, 거부·던짐은 한 번씩 센다 — 로그 이벤트는 그대로, 던지지 않는다", () => {
    const failures = new WriteFailureCount();
    const box = new MissedInbox({
      projectDir: (id) => path.join(root, id),
      inboxFile,
      takenFile,
      logger,
      now: () => NOW,
      writeFailures: failures,
    });
    expect(box.append("p1", note(1))).toBe(true);
    expect(failures.count()).toBe(0);

    // A folder where p2's inbox file should be cannot be read, so the write is refused.
    mkdirSync(inboxFile("p2"), { recursive: true });
    expect(box.append("p2", note(2))).toBe(false);
    expect(failures.count()).toBe(1);

    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("disk gone");
    });
    try {
      expect(() => box.append("p1", note(3))).not.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(failures.count()).toBe(2);
    expect(box.getWriteErrorCount()).toBe(2);
    expect(logger.snapshot().filter((e) => e.event === "missed_inbox.write_refused")).toHaveLength(1);
    expect(logger.snapshot().filter((e) => e.event === "missed_inbox.write_failed")).toHaveLength(1);
  });
});

describe("MissedInbox — 항목에 보관한 파일 경로 (T-1914)", () => {
  const withFiles = (n: number, ...names: string[]) => ({
    ...note(n),
    files: names.map((name) => ({ path: `/real/p1/${name}`, name, kind: "document" as const })),
  });

  it("T1914 I1 옛 형식 보관함 파일은 그대로 나오고 files 칸이 없다", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    const handed = inbox.take("p1");
    expect(handed?.items).toEqual([note(1)]);
    expect(handed?.items[0]).not.toHaveProperty("files");
    expect(logger.snapshot().filter((e) => e.event.startsWith("missed_inbox."))).toEqual([]);
  });

  it("T1914 I2 append → take → putBack → take 뒤에도 항목의 files 가 같다", () => {
    const item = withFiles(1, "a.pdf", "b.txt");
    expect(inbox.append("p1", item)).toBe(true);
    const first = inbox.take("p1");
    expect(first?.items).toEqual([item]);
    expect(inbox.putBack("p1", first!)).toBe(true);
    expect(inbox.take("p1")?.items[0]?.files).toEqual(item.files);
  });

  it("T1914 I3 확인 없이 재기동하면 복구된 항목의 files 가 남는다", () => {
    const item = withFiles(1, "a.pdf");
    inbox.append("p1", item);
    inbox.take("p1");
    const restarted = makeInbox();
    expect(restarted.recoverTaken("p1")).toBe(true);
    expect(restarted.take("p1")?.items).toEqual([item]);
  });

  it("T1914 I4 putBack 이 새로 쌓인 항목과 합쳐져도 files 는 자기 항목에 남는다", () => {
    const old = withFiles(1, "old.pdf");
    inbox.append("p1", old);
    const taken = inbox.take("p1")!;
    const fresh = withFiles(2, "fresh.pdf");
    inbox.append("p1", note(3));
    inbox.append("p1", fresh);
    inbox.putBack("p1", taken);
    expect(inbox.take("p1")?.items).toEqual([old, note(3), fresh]);
  });

  it("T1914 I5 상한을 넘어 밀려나도 남은 항목의 files 는 그대로다", () => {
    for (let n = 1; n <= 21; n++) inbox.append("p1", n % 2 === 0 ? withFiles(n, `f${n}.pdf`) : note(n));
    const handed = inbox.take("p1")!;
    expect(handed.items).toHaveLength(20);
    expect(handed.dropped).toBe(1);
    expect(handed.items[0]).toEqual(withFiles(2, "f2.pdf"));
    expect(handed.items[19]).toEqual(note(21));
  });
});

describe("MissedInbox — 모델 글 표시와 일부만 나간 묶음 (T-2014)", () => {
  const marked = { ...note(1), format: "markdown" as const };

  it("T-2014 A1 표시 없는 옛 파일은 그대로 건네고 경고·격리가 없다", () => {
    writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
    expect(inbox.take("p1")).toEqual({ items: [note(1)], dropped: 0 });
    expect(logger.snapshot()).toEqual([]);
  });

  it("T-2014 A4 표시는 꺼내기·되넣기·재기동 복구를 지나도 남는다", () => {
    inbox.append("p1", marked);
    const taken = inbox.take("p1")!;
    expect(inbox.putBack("p1", taken)).toBe(true);
    expect(inbox.take("p1")?.items).toEqual([marked]);
    const restarted = makeInbox();
    expect(restarted.recoverTaken("p1")).toBe(true);
    expect(restarted.take("p1")?.items).toEqual([marked]);
  });

  it("T-2014 A6 본문이 빈 항목도 되넣기와 재기동 복구를 지나 그대로이고 격리되지 않는다", () => {
    const empty = { ...marked, text: "", files: [{ path: "/p/a.pdf", name: "a.pdf", kind: "document" as const }] };
    expect(inbox.putBack("p1", { items: [empty], dropped: 0 })).toBe(true);
    expect(inbox.take("p1")?.items).toEqual([empty]);
    const restarted = makeInbox();
    expect(restarted.recoverTaken("p1")).toBe(true);
    expect(restarted.take("p1")).toEqual({ items: [empty], dropped: 0 });
  });

  it("T-2014 G3 남은 것만 되넣으면 새로 온 것보다 앞이고, 재기동이 이미 나간 것을 되살리지 않는다", async () => {
    inbox.append("p1", note(1));
    inbox.append("p1", note(2));
    const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
    const outcome = await deliver("p1", (missed) => {
      inbox.append("p1", note(3));
      return { left: { items: missed.items.slice(1), dropped: 0 }, error: "E" };
    });
    expect(outcome).toEqual({ kind: "failed", error: "E", restored: true });
    const restarted = makeInbox();
    expect(restarted.recoverTaken("p1")).toBe(false);
    expect(restarted.take("p1")?.items).toEqual([note(2), note(3)]);
  });

  it.skipIf(process.getuid?.() === 0)("T-2014 G4 이미 보인 읽기 불가 안내는 나머지를 되넣은 뒤 다시 오지 않고, 안 보였으면 다시 온다", () => {
    for (const shown of [true, false]) {
      const box = makeInbox();
      writeFileSync(takenFile("p1"), JSON.stringify({ items: [], dropped: 0 }));
      chmodSync(takenFile("p1"), 0o000);
      try {
        writeFileSync(inboxFile("p1"), JSON.stringify({ items: [note(1)], dropped: 0 }));
        const taken = box.take("p1")!;
        expect(taken.damage).toEqual([expect.objectContaining({ kind: "unreadable" })]);
        box.putBack("p1", shown ? { items: taken.items, dropped: 0 } : taken);
        writeFileSync(takenFile("p1"), "{}");
        chmodSync(takenFile("p1"), 0o000);
        expect((box.take("p1")?.damage ?? []).length).toBe(shown ? 0 : 1);
      } finally {
        rmSync(takenFile("p1"), { force: true });
        rmSync(inboxFile("p1"), { force: true });
      }
    }
  });
});
