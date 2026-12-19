/**
 * Broken YAML bodies that hold a marker (T-1736): a reason or log line made from one of them must name the
 * position and never carry the marker.
 */
export const YAML_MARK = "sk-TESTSECRET-y7";

/** The marker sits before, at and after the place where the text stops being YAML. */
export const BROKEN_YAML_WITH_MARK: ReadonlyArray<readonly [string, string]> = [
  ["들여쓰기 오류", `rules:\n  - effect: ${YAML_MARK}\n   tools: x\n`],
  ["정의 안 된 별칭", `rules:\n  - effect: *${YAML_MARK}\n`],
  ["알 수 없는 태그", `rules:\n  - effect: !<${YAML_MARK}> x\n`],
  ["닫히지 않은 따옴표", `rules:\n  - effect: "${YAML_MARK}\n`],
  ["중복 키", `${YAML_MARK}: 1\n${YAML_MARK}: 2\n`],
];
