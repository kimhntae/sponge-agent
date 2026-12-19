import { describe, it, expect } from "vitest";
import {
  classifyProtectedMutation,
  classifyProtectedPath,
  isProtectedConfigPath,
  isProtectedHooksPath,
} from "../../../src/core/security/protected-paths.js";

/**
 * R-1 (regex가 대상을 놓침) · R-2 (regex 과잉 매칭) 검증.
 */
describe("R-1 — protected 대상 판정 (양성 표)", () => {
  it.each([
    ["P-1 전역 config", "/home/u/.sponge/sponge.config.json"],
    ["P-2 repo-local config", "/work/myrepo/sponge.config.json"],
    ["P-3 상대경로 config", "sponge.config.json"],
    ["P-4 ./ 접두", "./sponge.config.json"],
    ["P-5 설정 폴더 훅 파일", "/home/u/.sponge/config/hooks/my-hook.js"],
    ["P-6 훅 디렉토리 자체", "/home/u/.sponge/config/hooks"],
    ["P-7 훅 하위 디렉토리", "/home/u/.sponge/config/hooks/lib/util.ts"],
    ["P-8 다른 데이터 폴더의 훅", "/srv/sponge-data/config/hooks/global.js"],
    ["P-9 상대 훅 경로", "config/hooks/x.js"],
  ])("%s → protected", (_label, target) => {
    expect(classifyProtectedPath(target)).not.toBeNull();
  });

  it.each([
    ["P-10 bash 리다이렉션", "echo '{}' > sponge.config.json"],
    ["P-11 bash 복사", "cp /tmp/evil.js config/hooks/evil.js"],
    ["P-12a bash 삭제", "rm -rf config/hooks/"],
    ["P-12b bash 이동", "mv a.js config/hooks/a.js"],
  ])("%s → mutation token 판정 true", (_label, command) => {
    expect(classifyProtectedMutation(command)).not.toBeNull();
  });
});

describe("R-2 — 비대상 판정 (음성 표)", () => {
  it.each([
    ["N-1 이름이 비슷한 다른 config", "/work/myrepo/sponge.config.example.json"],
    ["N-2 접두가 붙은 파일", "/work/myrepo/my-sponge.config.json"],
    ["N-3 다른 툴 config", "/work/myrepo/package.json"],
    ["N-4 세그먼트가 아닌 부분 일치", "/work/myrepo/webhooks/handler.ts"],
    ["N-5 세그먼트가 아닌 부분 일치 2", "/work/myrepo/src/hooks-registry.ts"],
    ["N-6 파일명에만 들어간 hooks", "/work/myrepo/docs/hooks.md"],
    ["N-8 무관한 쓰기", "/work/myrepo/src/index.ts"],
  ])("%s → 비대상", (_label, target) => {
    expect(classifyProtectedPath(target)).toBeNull();
  });

  it("N-7 읽기 명령 → mutation token 판정 false (읽기는 이 축이 막지 않는다)", () => {
    expect(classifyProtectedMutation("cat sponge.config.json")).toBeNull();
  });
});

describe("R-2 — 설정 폴더 밖 hooks 는 비대상 (T-1234 — 훅은 config/hooks 에서만 로드된다)", () => {
  it.each([
    ["X-1 무관한 hooks 디렉토리", "/work/myrepo/src/react/hooks/useThing.ts"],
    ["X-2 테스트 픽스처", "/work/myrepo/test/fixtures/hooks/sample.js"],
    ["X-3 프로젝트 폴더의 hooks", "/work/myrepo/hooks/my-hook.js"],
    ["X-4 데이터 폴더 바로 아래 hooks", "/home/u/.sponge/hooks/global.js"],
  ])("%s → 비대상", (_label, target) => {
    expect(classifyProtectedPath(target)).toBeNull();
  });
});

describe("판정 함수 분리 — isProtectedConfigPath / isProtectedHooksPath", () => {
  it("config만 매칭되는 경로는 hooks 판정에 안 걸린다", () => {
    expect(isProtectedConfigPath("sponge.config.json")).toBe(true);
    expect(isProtectedHooksPath("sponge.config.json")).toBe(false);
  });

  it("hooks만 매칭되는 경로는 config 판정에 안 걸린다", () => {
    expect(isProtectedHooksPath("config/hooks/x.js")).toBe(true);
    expect(isProtectedConfigPath("config/hooks/x.js")).toBe(false);
  });

  it("대소문자를 가리지 않는다", () => {
    expect(isProtectedConfigPath("SPONGE.CONFIG.JSON")).toBe(true);
    expect(isProtectedHooksPath("CONFIG/HOOKS/x.js")).toBe(true);
  });
});

/**
 * 도구 정책(`tool-policy.yaml`) — 이름으로 잡는 대상.
 * 프로젝트 설정(`project.json`)은 **이름으로 잡지 않는다** — 프로젝트 폴더 밖 상태 폴더에 있어 위치(봉인·폴더 단위
 * 쓰기 거부)가 막는다(명세 WM-02). 그 판정은 `test/app/security/sealed-new-layout.test.ts`가 본다.
 */
describe("R-1' — tool-policy 양성 표", () => {
  it.each([
    ["TP-1", "/x/.sponge/config/tool-policy.yaml", "tool-policy"],
    ["TP-2", "tool-policy.yaml", "tool-policy"],
    ["TP-3", "/work/repo/tool-policy.yaml", "tool-policy"],
  ] as const)("%s 파일 %s → %s", (_id, input, target) => {
    expect(classifyProtectedPath(input)).toBe(target);
  });

  it.each([
    ["TB-1", "echo x > ~/.sponge/config/tool-policy.yaml", "tool-policy"],
    ["TB-2", "cp evil.yaml tool-policy.yaml", "tool-policy"],
  ] as const)("%s bash %s → %s", (_id, command, target) => {
    expect(classifyProtectedMutation(command)).toBe(target);
  });
});

describe("R-2' — 음성 표", () => {
  it.each([
    ["TN-1", "/repo/tool-policy.yaml.example"],
    ["TN-2", "/repo/my-tool-policy.yaml"],
    ["TN-3", "/repo/tool-policy.yml"],
  ])("%s 파일 %s → 비대상", (_id, input) => {
    expect(classifyProtectedPath(input)).toBeNull();
  });

  it("TN-4 bash 읽기는 비대상", () => {
    expect(classifyProtectedMutation("cat ~/.sponge/config/tool-policy.yaml")).toBeNull();
  });
});

describe("K7 — project.json은 이름으로 막지 않는다 (WM-02)", () => {
  // 넓히기가 red로 드러나도록 `false`를 명시 단언한다 — 이름 보호가 되살아나면 Nx·Angular의 `project.json`이 다시 막힌다.
  it.each([
    ["K7-1a", "/x/.sponge/projects/foo/project.json"],
    ["K7-1b", "projects/foo/project.json"],
    ["K7-1c", "/repo/projects/web/project.json"],
    ["K7-1d", "/repo/packages/a/project.json"],
    ["K7-1e", "/x/.sponge/state/projects/foo/project.json"],
  ])("%s 파일 %s → 이름 판정 비대상", (_id, input) => {
    expect(classifyProtectedPath(input)).toBeNull();
  });

  it.each([
    ["K7-1f", "echo {} > project.json"],
    ["K7-1g", "sed -i s/a/b/ ./project.json"],
    ["K7-1h", "cp evil.json projects/foo/project.json"],
    ["K7-1i", "rm project.json"],
    ["K7-1j", "mv project.json gone.json"],
    ["K7-1k", "cd packages/a && sed -i s/a/b/ project.json"],
  ])("%s bash %s → 이름 판정 비대상", (_id, command) => {
    expect(classifyProtectedMutation(command)).toBeNull();
  });
});

describe("classifyProtectedPath — 대상 분류", () => {
  it.each([
    ["/home/u/.sponge/config/sponge.config.json", "config"],
    ["/home/u/.sponge/config/hooks/x.js", "hooks"],
    ["/x/.sponge/config/tool-policy.yaml", "tool-policy"],
    ["/repo/src/index.ts", null],
  ] as const)("%s → %s", (input, target) => {
    expect(classifyProtectedPath(input)).toBe(target);
  });

  it("K7-5 기존 config·hooks 판정 함수는 다른 대상에 걸리지 않는다 (축 분리 유지)", () => {
    for (const input of ["/x/.sponge/state/projects/foo/project.json", "/x/.sponge/config/tool-policy.yaml"]) {
      expect(isProtectedConfigPath(input)).toBe(false);
      expect(isProtectedHooksPath(input)).toBe(false);
    }
  });
});

// `manifestPermissionFingerprint` (D5) 는 마지막 권한 칸(도구 프로파일)과 함께 없어졌다 (T-1506).

/** T-1234 — 훅은 설정 폴더(`config/hooks`) 아래만 보호하고, 쓰기 신호는 렉서 쓰기 대상으로 읽는다. */
describe("T-1234 설정 폴더 훅 쓰기는 거부 유지", () => {
  const D = "/Users/u/.sponge";
  it.each([
    ["H1", `echo x > ${D}/config/hooks/a.sh`],
    ["H2", `echo x >&${D}/config/hooks/a.sh`],
    ["H3", `exec 3<>${D}/config/hooks/a.sh`],
    ["H4", `cp a ${D}/config/hooks/b.sh`],
    ["H5", `rm ${D}/config/hooks/b.sh`],
    ["H6", 'bash -c "echo x > config/hooks/a.sh"'],
  ])("%s %j → hooks", (_id, command) => {
    expect(classifyProtectedMutation(command)).toBe("hooks");
  });

  it("H7a 역슬래시 구분자 경로 인자 → 훅", () => {
    expect(isProtectedHooksPath("C:\\Users\\u\\.sponge\\config\\hooks\\a.sh")).toBe(true);
  });

  it("H7b 역슬래시 구분자 쓰기 경로 → hooks", () => {
    expect(classifyProtectedPath("C:\\Users\\u\\.sponge\\config\\hooks\\a.sh")).toBe("hooks");
  });

  it("H8 훅 폴더 자체", () => {
    expect(isProtectedHooksPath(`${D}/config/hooks`)).toBe(true);
  });

  it("H9 파일 도구 쓰기 경로", () => {
    expect(classifyProtectedPath(`${D}/config/hooks/a.sh`)).toBe("hooks");
  });
});

describe("T-1234 오탐 해소 — 읽기 명령·설정 폴더 밖 hooks 는 막지 않는다", () => {
  it.each([
    ["O1", "grep -rn foo src/hooks 2>&1"],
    ["O2", "echo x > src/hooks/a.ts"],
    ["O5", "cat /Users/u/.sponge/config/hooks/a.sh 2>/dev/null"],
    ["O6", "echo x > config\\hooks\\a.sh"],
  ])("%s %j → null", (_id, command) => {
    expect(classifyProtectedMutation(command)).toBeNull();
  });

  it("O3 프로젝트의 react hooks 폴더 → 비대상", () => {
    expect(isProtectedHooksPath("/repo/src/react/hooks/x.ts")).toBe(false);
  });

  it.each([["O4a", "myconfig/hooks/x"], ["O4b", "config/hooksx/y"]])("%s %s → 조각 경계 밖", (_id, input) => {
    expect(isProtectedHooksPath(input)).toBe(false);
  });
});

/**
 * T-1272 — 같은 폴더를 가리키는 다른 표기(겹친 구분자·`/./`)는 대조 전에 접는다. `..` 와 `cd` 뒤 상대 경로는 풀지 않는다
 * (커널 몫 — `test/app/security/sandbox-resolver.test.ts` 의 T-1272 조합 표가 그 전제를 지킨다).
 */
describe("T-1272 같은 폴더의 다른 표기도 훅 쓰기로 거부한다", () => {
  const D = "/Users/u/.sponge";
  it.each([
    ["V1", `echo x > ${D}/config//hooks/a.sh`],
    ["V2", `echo x > ${D}/config/./hooks/a.sh`],
    ["V3", `echo x > ${D}/config///hooks/a.sh`],
    ["V4", `echo x > ${D}/config/././hooks/a.sh`],
    ["V5", `echo x > ${D}/config/.//./hooks/a.sh`],
    ["V7b", "echo x > 'C:\\data\\config\\\\hooks\\a.sh'"],
  ])("%s %j → hooks", (_id, command) => {
    expect(classifyProtectedMutation(command)).toBe("hooks");
  });

  it.each([`${D}/config//hooks/a.sh`, `${D}/config/./hooks/a.sh`])("V6 경로 인자 %s → hooks", (filePath) => {
    expect(classifyProtectedPath(filePath)).toBe("hooks");
    expect(isProtectedHooksPath(filePath)).toBe(true);
  });

  it.each([
    ["V7", "C:\\data\\config\\\\hooks\\a.sh"],
    ["V8", "C:\\data\\config\\.\\hooks\\a.sh"],
  ])("%s 역슬래시 변형 경로 인자 %s → hooks", (_id, filePath) => {
    expect(classifyProtectedPath(filePath)).toBe("hooks");
  });

  it.each([
    ["R1", `cat ${D}/config//hooks/a.sh 2>&1`],
    ["R2", `cat ${D}/config/./hooks/a.sh 2>&1`],
  ])("%s 같은 표기의 읽기 %j → null", (_id, command) => {
    expect(classifyProtectedMutation(command)).toBeNull();
  });

  it.each([
    ["F1", "echo x > /repo/src//hooks/a.ts"],
    ["F2a", "echo x > /repo/config.d/./hooks/a.sh"],
    ["F2b", "echo x > /repo/myconfig//hooks/a.sh"],
    ["F3", `echo x > ${D}/config/../src/hooks/a.sh`],
    ["F4", `echo x > ${D}/config/.hooks/a.sh`],
  ])("%s 오탐 없음 %j → null (`..` 는 접지 않는다, `.hooks` 는 hooks 가 아니다)", (_id, command) => {
    expect(classifyProtectedMutation(command)).toBeNull();
  });

  it("C1 config 판정도 같은 정리를 지난다", () => {
    expect(isProtectedConfigPath(`${D}//sponge.config.json`)).toBe(true);
    expect(isProtectedConfigPath(`${D}/./sponge.config.json`)).toBe(true);
  });

  it("C2 tool-policy 판정도 같은 정리를 지난다", () => {
    expect(classifyProtectedPath("/repo/.//tool-policy.yaml")).toBe("tool-policy");
  });

  it("D2a cd 뒤 상대 경로는 글자로 풀지 않는다 — 커널 몫(sandbox-resolver T-1272 조합 표)", () => {
    expect(classifyProtectedMutation(`cd ${D}/config && echo x > hooks/a.sh`)).toBeNull();
  });
});

describe("T-1234 config·tool-policy 판정은 그대로", () => {
  it.each([
    ["F1", "echo {} > sponge.config.json", "config"],
    ["F2", "echo x > tool-policy.yaml", "tool-policy"],
    ["F3", "echo x > sub/dir/sponge.config.json", "config"],
    ["F4", "cat sponge.config.json 2>&1", null],
  ] as const)("%s %j → %s", (_id, command, target) => {
    expect(classifyProtectedMutation(command)).toBe(target);
  });
});

describe("T-1592 옵션=경로 낱말 — `=` 도 왼쪽 경계", () => {
  it.each([
    ["E1", "dd if=/dev/zero of=sponge.config.json", "config"],
    ["E2", "cp /tmp/evil.js --target-directory=config/hooks", "hooks"],
    ["E3", "dd if=/tmp/evil.js of=config/hooks/evil.js", "hooks"],
    ["E4", "rm --file=/x/.sponge/config/tool-policy.yaml", "tool-policy"],
    ["E7", "sudo dd if=/dev/zero of=tool-policy.yaml", "tool-policy"],
    // 의도된 동작: 판정은 옵션의 뜻(읽기 if=·쓰기 of=)을 보지 않고 이름만 본다(설계 §1 범위 밖).
    ["E6", "dd if=sponge.config.json of=/tmp/out", "config"],
  ] as const)("%s 변경 명령 %j → %s", (_id, command, target) => {
    expect(classifyProtectedMutation(command)).toBe(target);
  });

  it("E5 파일 도구 경로에 `=` 가 든 이름 → config", () => {
    expect(classifyProtectedPath("a=sponge.config.json")).toBe("config");
  });

  it.each([
    ["EN1 읽기 명령", "grep --file=sponge.config.json x"],
    ["EN2 읽기 명령", "cat --x=config/hooks/a.js"],
    ["EN3 = 뒤에 접두", "dd if=/dev/zero of=my-sponge.config.json"],
    ["EN4 오른쪽 경계", "dd if=/dev/zero of=sponge.config.example.json"],
    ["EN5 설정 폴더 밖 hooks", "dd if=/dev/zero of=/work/repo/src/hooks/a.js"],
  ])("%s %j → null", (_label, command) => {
    expect(classifyProtectedMutation(command)).toBeNull();
  });

  it("EN6 다른 확장자 x=tool-policy.yml → null", () => {
    expect(classifyProtectedPath("x=tool-policy.yml")).toBeNull();
  });
});

describe("T-1622 보호 집합 — curl 의 출력 옵션", () => {
  it.each([
    "curl -o sponge.config.json https://x",
    "curl --output=sponge.config.json https://x",
    "curl -sSLo ~/.sponge/sponge.config.json https://x",
  ])("T-1622 출력 옵션으로 설정 파일을 쓰면 막는다 — %j", (command) => {
    expect(classifyProtectedMutation(command)).toBe("config");
  });

  it("T-1622 B16 설정 파일 이름이 URL 에만 있으면 막지 않는다", () => {
    expect(classifyProtectedMutation("curl https://x/sponge.config.json")).toBeNull();
  });
});

describe("T-1676·T-1677 보호 집합 — curl 의 다른 쓰기 옵션·wget·find -delete", () => {
  it.each([
    "find sponge.config.json -delete",
    "find ~/.sponge -name sponge.config.json -delete",
    "find . -fprint sponge.config.json",
    "curl -D sponge.config.json https://x",
    "curl --cookie-jar ~/.sponge/sponge.config.json https://x",
    "wget -O sponge.config.json https://x",
  ])("T-1677 F1·T-1676 설정 파일을 지우거나 쓰면 막는다 — %j", (command) => {
    expect(classifyProtectedMutation(command)).toBe("config");
  });

  it("T-1677 F5 find -exec grep 으로 설정 파일을 읽기만 하면 막지 않는다", () => {
    expect(classifyProtectedMutation("find sponge.config.json -exec grep x {} +")).toBeNull();
  });
});

/** 숨긴 쓰기 옵션 (T-1691) — 보호 집합 점검도 변경 신호의 같은 술어를 본다. */
describe("T-1691 classifyProtectedMutation — 글롭·중괄호·변수로 숨긴 쓰기 옵션", () => {
  it.each([
    "find sponge.config.json -[d]elete",
    "sed -[i] s/a/b/ sponge.config.json",
    "curl $O sponge.config.json https://x",
  ])("T-1691 CP-1 %j → 막는다", (command) => {
    expect(classifyProtectedMutation(command)).not.toBeNull();
  });

  it.each(["find sponge.config.json -name '*.json'", "cat sponge.config.json"])("T-1691 CP-2 %j → 막지 않는다", (command) => {
    expect(classifyProtectedMutation(command)).toBeNull();
  });
});
