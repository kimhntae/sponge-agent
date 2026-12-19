/**
 * 도구 정책 패턴 중 minimatch 가 읽지 못하는(던지는) 것 — 테스트가 반복으로 만든다(T-1814).
 *
 * 글자 그대로 적지 않고, 개수는 어느 minimatch 버전의 한도보다도 넉넉히 큰 수일 뿐 단언에 쓰지 않는다.
 * 둘 다 표지 `UNREADABLE_PATTERN_MARK` 를 품는다 — 출력·오류에 패턴 글자가 섞였는지 이 표지로 본다.
 */
export const UNREADABLE_PATTERN_MARK = "ZQXMARK";

const MANY = 1000;

/** 한 경로 조각에 extglob 을 잔뜩 이어 붙인 패턴. */
export const P_EXT = `${UNREADABLE_PATTERN_MARK}${"+(a)".repeat(MANY)}`;

/** `[...]` 안에 extglob 여는 글자쌍을 잔뜩 넣은 패턴 — 실제 extglob 이 아니어도 던진다. */
export const P_CLASS = `${UNREADABLE_PATTERN_MARK}[${"+(".repeat(MANY)}]`;
