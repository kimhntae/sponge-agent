import { describe, it, expect } from "vitest";
import { isDeniedByTrustClamp } from "../../../src/app/security/tool-capability-tables.js";
import { KNOWN_TOOL_NAMES } from "../../helpers/canonical-tool-registry.js";

/**
 * 제3자 입력 세션에서 이름으로 막히는 도구 집합 — 도구 프로파일을 없애기(T-1506) **전** main 에서 얻은 값.
 *
 * `READONLY_DENY_RULES` 는 프로파일과 제3자 축이 같이 쓰던 목록이었다. 프로파일을 지우며 목록이 하나라도
 * 빠지면 제3자 대화가 넓어진다(PM-16). 이 기대값은 그 변경 전 커밋에서 고정했다 — 코드에 맞춰 고치지 않는다.
 * 도구가 새로 생겨 집합이 커지는 것은 다른 변경이다: 그때는 이 목록에 더한다(빼지는 않는다).
 */
const BASELINE_THIRD_PARTY_DENIED: readonly string[] = [
  "bash",
  "browser_click",
  "browser_close",
  "browser_open",
  "browser_read",
  "browser_responses",
  "browser_screenshot",
  "browser_scroll",
  "browser_type",
  "cron_create",
  "cron_delete",
  "cron_list",
  "cron_update",
  "delete_file",
  "edit_file",
  "move_file",
  // T-2231: a new tool — the pictures the owner sent open only in the owner's own conversation (readsOwnerRecords).
  "picture_view",
  "project_create",
  "project_delete",
  "project_distill",
  "project_list",
  // T-2409: a new tool — the files the owner sent, likewise (readsOwnerRecords, mutates).
  "received_file",
  // T-1863: a new tool that only the third-party axis denies (sendsFiles).
  "send_file",
  "skill_create",
  "skill_update",
  "system_jobs_history",
  "user_profile_update",
  "write_file",
];

describe("PM-16 third-party deny set unchanged after profile removal", () => {
  it("PM-16 제3자 축이 막는 도구 집합이 프로파일 제거 전과 같다", () => {
    const denied = KNOWN_TOOL_NAMES.filter((tool) => isDeniedByTrustClamp("third-party", tool)).sort();
    expect(denied).toEqual([...BASELINE_THIRD_PARTY_DENIED].sort());
  });
});
