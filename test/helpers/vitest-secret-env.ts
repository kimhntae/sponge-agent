/**
 * 셸의 비밀이 테스트 결과를 바꾸거나 바깥 API 로 나가지 않게, vitest 설정을 읽는 자리에서 지운다. 설정마다
 * `import "./test/helpers/vitest-secret-env.js";` 한 줄이면 워커와 테스트가 띄우는 자식 프로세스가 지워진 env 를 물려받는다.
 * 테스트가 스스로 넣는 가짜 값은 그 뒤에 들어가므로 그대로 쓰인다.
 *
 * `test/setup.ts` 가 아닌 이유: 목록을 가진 `env.ts` 가 `node:fs/promises`·`config-file` 까지 끌어와, setup 에서 읽으면 그 모듈을
 * `vi.mock` 하는 테스트가 조용히 실제 구현을 쓴다.
 */
import { SPONGE_SECRET_ENV_NAMES } from "../../src/platform/config/env.js";

for (const name of SPONGE_SECRET_ENV_NAMES) delete process.env[name];
