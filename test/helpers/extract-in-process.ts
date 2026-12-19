/**
 * `WebFetchDeps.extractPage` 의 테스트용 — 자식 프로세스를 띄우지 않고 이 프로세스에서 바로 바꾼다.
 * 자식 프로세스·시간·메모리 한도는 `page-extractor.test.ts` 가 본다.
 */
import { extractHtml } from "../../src/adapters/tools/web/fetch-utils.js";
import type { PageExtractor } from "../../src/adapters/tools/web/page-extractor.js";

export const extractInProcess: PageExtractor = (params) => extractHtml(params);
