/**
 * 테스트용 도구 정의의 보안 사실 — 전부 거짓(T-1516). `defineTool` 이 4번째 인자로 사실을 요구하게 되어, 정책 판정과 무관한
 * 가짜 도구들이 쓰는 값이다. 운영 도구의 사실은 각 정의에 있고 표는 `TOOL_CATALOG` 에서 파생되므로, 이 값은 어떤 표에도
 * 들어가지 않는다 — 실존 이름의 사실이 필요한 테스트는 `listKnownTools()`(카탈로그의 사실)를 쓴다.
 */
import type { ToolSecurity } from "../../src/contracts/tools/registry.js";

export const TEST_TOOL_SECURITY: ToolSecurity = {
  mutates: false,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
};
