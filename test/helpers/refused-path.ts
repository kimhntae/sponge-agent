/**
 * 소유자 세션의 hard 거부 사유 뒤에 붙는 경로 문장(T-074) — 기대값을 문자열 리터럴이 아니라 카탈로그로 만든다.
 */
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../src/core/text/template.js";

export const refusedPath = (asWritten: string): string =>
  fillTemplate(MODEL_COPY.deny.approval.hardDenyPath, { path: asWritten });
