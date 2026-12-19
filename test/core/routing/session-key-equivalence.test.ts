/**
 * T-218 — byte-for-byte equivalence corpus for session-key normalization.
 *
 * The snapshots were filled from the code BEFORE the T-218 rename and rewrite. Only the two adapter lines
 * below may change when the functions are renamed; every snapshot value must stay as it is.
 */
import { describe, expect, it } from "vitest";
import * as sk from "../../../src/core/routing/session-key.js";
import { describeSessionKey } from "../../../src/core/routing/session-key-view.js";

// --- adapters (the only lines a rename may touch) ---
const normalize = (requestKey: string | undefined, projectId?: string): string => sk.normalizeStoreSessionKey(requestKey, projectId);
const projectOf = (key: string | undefined): string => sk.projectIdOfSessionKey(key);
// ---

const REQUEST_KEYS = [
  "",
  "  ",
  "main",
  "MAIN",
  " Main ",
  "tg:1",
  " Tg:1 ",
  "cli:main",
  "project:",
  "PROJECT:",
  "project::",
  "project: :a",
  "project::a",
  "project:a",
  "project:a:",
  "project:a::b",
  " PROJECT:A B:C ",
  "project:My Proj!:cron:job",
  "Project:X:Y",
  "cron:job",
  "subagent:x",
  "acp:x",
  "project:x:subagent:y",
  "Key",
  "project:Kelvin:a",
  "K",
];
const PROJECT_IDS: Array<string | undefined> = [undefined, "daily", "X Y", "", " Alpha "];

describe("T-218 세션 키 등가 말뭉치", () => {
  it("E1 요청 키 × projectId → 저장 키", () => {
    const table: Record<string, string> = {};
    for (const projectId of PROJECT_IDS) {
      for (const requestKey of [undefined, ...REQUEST_KEYS]) {
        table[`${JSON.stringify(projectId ?? null)} ${JSON.stringify(requestKey ?? null)}`] = normalize(requestKey, projectId);
      }
    }
    expect(table).toMatchSnapshot();
  });

  it("E2 키 → projectId", () => {
    const table: Record<string, string> = {};
    for (const key of [undefined, ...REQUEST_KEYS, "project:My Proj!:a", "project: Alpha :a"]) {
      table[JSON.stringify(key ?? null)] = projectOf(key);
    }
    expect(table).toMatchSnapshot();
  });

  it("E3 정규화한 키의 종류 — main 판정", () => {
    const kinds: Record<string, string> = {};
    for (const requestKey of ["", "main", "MAIN", "project:", "tg:1", "cli:main", "project:a:cron:x"]) {
      kinds[requestKey] = describeSessionKey(sk.normalizeStoreSessionKey(requestKey)).kind;
    }
    expect(kinds).toMatchSnapshot();
  });
});
