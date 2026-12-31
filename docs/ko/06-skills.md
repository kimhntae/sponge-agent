# Skills 시스템

Skills는 에이전트의 시스템 프롬프트를 보강하는 명령어 집합입니다.
`/스킬이름 <메시지>` 형식으로 호출할 수 있습니다 — CLI REPL과 Telegram 모두 같습니다([05-telegram.md](05-telegram.md)).

---

## 개요

- 스킬은 `SKILL.md` 파일 하나로 정의됩니다
- 활성화 조건(바이너리 존재, 환경 변수)을 지정할 수 있습니다
- 조건이 충족된 스킬만 로드되며, 시스템 프롬프트에는 **메타데이터(name·description)만** 주입됩니다 — 본문과 스킬 폴더 위치는 에이전트가 사용 시점에 `skill_view` 도구로 읽습니다 (lazy-load). 스킬이 늘어도 기본 컨텍스트가 커지지 않습니다
- 스킬은 Gateway 가 로드하고, CLI REPL 은 자동완성·피커에 쓸 목록을 Gateway 에서 받아 옵니다

---

## 스킬 디렉토리 구조

```
skills/
└── <스킬이름>/
    └── SKILL.md
```

세 곳을 탐색하며, 같은 이름이면 뒤쪽이 우선합니다:

1. 내장 `skills/` (sponge 에 들어 있음)
2. `~/.sponge/shared/skills/` (사용자 스킬 — 모든 프로젝트가 함께 씁니다)
3. `~/.sponge/projects/<프로젝트>/skills/` (프로젝트 전용 스킬 — 최우선, 프로젝트가 자기 방식으로 override 가능)

내장 스킬은 어느 대화에서나 승인 창 없이 읽히고, 에이전트가 고치거나 지울 수 없습니다(승인·bypass로도 열리지 않음). 내용을 바꾸려면 사용자 스킬이나 프로젝트 스킬로 override 하세요.

### 내장 스킬 켜고 끄기

내장 스킬은 sponge 에 들어 있는 스킬입니다.

쓰지 않는 내장 스킬은 CLI, Telegram(소유자 1:1 대화), `sponge setup` 의 내장 스킬 단계에서 끕니다. 어디서 끄든 재시작 없이 다음 턴부터, 모든 프로젝트와 채널에 적용됩니다.

```
/skills off weather
/skills on weather
```

Telegram 에서도 같은 두 명령을 보냅니다([05-telegram.md](05-telegram.md)). CLI 는 `/skills` 피커에서도 켜고 끕니다. 화면에는 「내장 스킬」이라고 나오는 구역의 줄에서 **Space** 를 누릅니다.

```
── 내장 스킬 ──   [x] 켜짐 · [ ] 꺼짐 · [-] 설정 필요
  [-] calendar                  Google 캘린더 일정 보기·만들기
  [x] github                    GitHub 이슈·PR·CI 확인과 작업
> [-] notion                    Notion 페이지 검색·읽기
  [x] weather                   도시·지역의 현재 날씨와 짧은 예보
  notion — 설정 필요: 환경 변수 NOTION_API_KEY 가 없어 지금은 쓰이지 않습니다.
```

| 표시 | 뜻 |
|---|---|
| `[x]` | 켜짐 |
| `[ ]` | 꺼짐 |
| `[-]` | 설정 필요 — 실행 파일이나 환경 변수가 없어 지금은 쓰이지 않습니다. Space 로 바꾸지 않습니다 |

무엇이 없는지는 커서를 `[-]` 줄에 올리면 목록 아래 두 줄까지 나옵니다(넘치면 둘째 줄 끝이 `…` 로 잘리고, 화면이 아주 낮으면 한 줄입니다). 화면이 좁으면 범례는 안내 줄 아래로 옮겨 가고, 화면이 낮으면 빠질 수 있습니다. `sponge setup` 의 내장 스킬 단계도 같은 모양입니다.

같은 이름의 사용자·프로젝트 스킬이 대신 쓰이는 줄에는 그 사실이 함께 보입니다. 그 스킬이 요구하는 실행 파일이나 환경 변수가 없으면 둘 다 쓰이지 않으므로, 줄에는 가려졌지만 쓰이지 않는다고 나오고 무엇이 없는지는 목록 아래에 나옵니다. Enter 는 다른 스킬처럼 입력창에 `/이름 ` 을 채웁니다.

- 끈 스킬은 시스템 프롬프트의 스킬 목록에서 빠지고, 에이전트가 부르면 "소유자가 껐다"는 답을 받습니다. 예약 실행에서도 같습니다
- CLI 와 Telegram 에서 끈 스킬을 `/이름` 으로 부르면 모델을 돌리지 않고 꺼져 있다는 안내와 켜는 명령을 바로 보여 줍니다. Telegram 의 안내는 그룹에도 나가므로, 명령이 되는 곳(소유자 1:1 대화나 CLI)을 함께 알려 줍니다
- 그 스킬이 `requires.env` 로 요구한 환경 변수도 에이전트의 셸에서 빠집니다. 켜져 있는 다른 스킬이 같은 변수를 요구하면 남습니다. 이미 떠 있던 셸은 다음 명령 때 한 번 다시 시작되어 작업 폴더와 셸 변수가 초기화되고, 그 셸에서 띄운 배경 프로세스도 끝납니다. 다시 켰을 때는 새로 뜨는 셸부터 변수가 들어갑니다
- 내장 스킬만 켜고 끕니다. 같은 이름의 사용자·프로젝트 스킬이 있으면 켜고 끄기와 무관하게 그 스킬이 내장 스킬을 대신합니다. 그 스킬의 조건이 맞지 않으면 내장 스킬로 돌아가지 않고 둘 다 쓰이지 않습니다
- `web-access` 를 끄면 경고가 나옵니다 — 검색·페이지 읽기·브라우저를 쓰는 순서와 막힌 사이트에서 멈추는 규칙이 이 스킬에 있습니다. 웹 도구 자체는 꺼지지 않습니다
- CLI 의 `/skills list` 와 Telegram 의 `/skills` 는 꺼진 내장 스킬과 조건이 맞지 않아 쓰이지 않는 내장 스킬, 조건이 맞지 않는 같은 이름의 사용자·프로젝트 스킬에 가려진 내장 스킬을 사유(없는 실행 파일·환경 변수)와 함께 보여 줍니다

끈 이름은 설정 파일의 `skills.disabled` 에 저장됩니다([01-installation.md](01-installation.md)).

---

## SKILL.md 형식

```markdown
---
name: github
description: Interact with GitHub using the `gh` CLI.
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---

# GitHub Skill

You are an expert at using the GitHub CLI (`gh`).
When asked to work with GitHub, use `gh` commands to...

## Available tools
- `gh pr list` — list pull requests
- `gh pr create` — create a new PR
...
```

### frontmatter 필드

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `name` | ✅ | 스킬 식별자 (슬래시 커맨드 이름). 소문자·숫자로 시작하고, 이어서 소문자·숫자·`_`·`-` 만, 모두 64자까지(`^[a-z0-9][a-z0-9_-]{0,63}$`) — 맞지 않으면 초안 만들기·승인이 거부됩니다 |
| `description` | ✅ | `/help` 출력 + 스킬 카탈로그에 표시되는 설명 |
| `metadata` | — | **JSON 한 줄**로 적는다 (아래 참조) |

`metadata`는 YAML 중첩이 아니라 **JSON 문자열 한 줄**이며, 게이팅 키는
`sponge.requires.bins` / `sponge.requires.env`입니다:

```yaml
metadata: {"sponge": {"requires": {"bins": ["curl", "python3"], "env": ["NOTION_API_KEY"]}}}
```

| 경로 | 설명 |
|------|------|
| `sponge.requires.bins` | 이 바이너리들이 PATH에 **실행 가능**하게 있어야 스킬이 활성화됨 |
| `sponge.requires.env` | 이 환경 변수들이 설정돼 있고 비어 있지 않아야 활성화됨 |

`requires`가 아예 없으면 스킬은 **항상 활성**입니다.

조건이 맞지 않는 프로젝트·공용 스킬은 모델에게 실리지 않습니다. CLI 의 `/skills list` 와 Telegram 의 `/skills` 가 `⚠` 줄에 없는 실행 파일·환경 변수를 알려 주고, `/skills show <name>` 도 원문 앞에 같은 사유를 붙입니다. `/skills` 피커에서는 프로젝트 스킬 줄에 `⚠ 설정 필요`가 붙습니다(공용 스킬은 피커에 나오지 않습니다). 승인이 필요한 프로젝트 스킬에는 승인 안내가 먼저 나옵니다.

> ✅ **`sponge` 안의 필드명 오타는 거부됩니다.** `requiresBin`처럼 잘못된 키를 쓰면 스킬이
> 로드되지 않습니다 — 이 네임스페이스는 sponge가 소유하므로 유효한 키(`requires.bins` ·
> `requires.env`)를 전부 알기 때문입니다. 반면 **최상위**의 모르는 키는 허용되므로 다른
> 도구의 메타데이터를 같은 줄에 둘 수 있습니다.

> ✅ **반면 `metadata` 자체가 깨지면 스킬은 로드되지 않습니다**. JSON 문법
> 오류, 값이 빈 `metadata:`, 그리고 모양이 틀린 선언(`"bins": 42`, `"env": null`처럼 문자열
> 배열이 아닌 경우)은 전부 **스킬을 제외**하고 `skills.metadata.malformed` 경고를 남깁니다.
> 게이팅 선언이 깨진 채로 로드되면 요건 검사 없이 노출되기 때문입니다. 스킬이 갑자기
> 목록에서 사라졌다면 이 경고를 먼저 확인하세요 — `metadata` 줄의 오타가 원인일 수 있습니다.
> `metadata` 줄이 **아예 없는** 스킬은 정상 로드됩니다(게이팅할 뜻이 없는 경우).

### 스킬 승인과 예약 실행

**프로젝트 스킬(`<프로젝트>/skills/`)은 승인 기록에 이름이 있을 때만 로드됩니다.** 에이전트가 쓴 초안은 `/skills approve <이름>` 으로 승인해야 켜지고,
승인하면 기록에 그 폴더 이름이 남습니다. 모델이 파일 도구·bash 로 `skills/` 아래에 직접 만든 SKILL.md, 사람이 손으로 만든 SKILL.md 도
기록이 없으면 로드되지 않고(경고 `skills.unapproved_excluded`), `/skills list` 에 `⚠ <이름> — 승인 기록이 없어 꺼져 있음…`, 피커에 `⚠ 승인 필요`로 보입니다 —
`/skills approve <이름>` 으로 검사 후 켭니다. 승인 기록 파일이 깨졌으면 프로젝트 스킬은 하나도 로드되지 않습니다(경고 로그).
더 새 sponge 가 쓴 승인 기록이면(새 버전을 쓰다 옛 버전으로 되돌린 경우) 이 버전은 그 기록을 바꾸지 않습니다 — 프로젝트 스킬은 모두 꺼지고(`/skills list` 가 그 이유를 한 줄로 알립니다, 경고 `skills.approval_record.newer`), 승인·삭제·되돌리기는 거절됩니다. 기록은 그대로 남아 있으니 새 버전으로 다시 올리면 이어집니다 — 기록 파일은 손대지 마세요.
`/skills delete` 는 기록도 지우고 `/skills restore` 가 다시 씁니다. 이미 승인된 스킬을 소유자 대화에서 고치면 바로 반영됩니다 —
내용 해시를 대조하거나 다시 승인받지 않습니다. 예약 실행은 `skills/` 를 고치지 못합니다.

에이전트는 "스킬 상태 보여줘" 같은 질문에 `skill_status` 도구로 답합니다 — 켜짐 · 승인 필요 · 더 새 버전의 승인 기록이라 꺼짐 · 초안 대기 · 프로젝트 스킬 아님.

**스킬은 명령을 실행하는 도구가 아닙니다.** 스킬에 명령이 필요하면 SKILL.md 본문에 적어 두고, 에이전트가 `bash` 로 돌립니다.
예약 실행에서도 같습니다.

> ℹ️ **무엇이 막히나**: 위험한 명령(`sudo`·`rm -rf` 등), 프로젝트 개인 기억(`memory.md`·`todo.md`)과 승인 기록 변경은 차단되고,
> 예약 실행에서는 프로젝트 폴더 밖 경로가 승인 창 없이 거부됩니다([10-folder-access.md](10-folder-access.md)).
> 예약 실행 bash 는 개인 파일을 읽지 못하는 대신 외부 네트워크에 닿습니다.

> ⚠️ **예약 실행에서는 프로젝트 폴더 밖 경로가 거부됩니다.** 스킬 승인이 폴더 승인을 대신하지 않습니다.
> 폴더 밖을 건드리는 명령은 평소에는 승인 창이 뜨지만([10-folder-access.md](10-folder-access.md)),
> 예약 실행 세션에는 승인할 사람이 없어 거부됩니다(fail-closed).
> 네트워크 호출(`curl` 등)처럼 경로를 건드리지 않는 명령은 이 판정과 무관합니다.
>
> 등록 시점의 **사전 점검**이 이 경우를 미리 알려줍니다 — `cron_create` 응답에 어떤
> 도구가 막힐지 경고가 붙습니다. `bash` 도 실행 때와 같은 경로 판정을 받아(셸은 돌리지 않습니다),
> 스킬·지시 파일이나 개인 기억을 건드리는 명령이면 도구 이름과 사유가 경고에 함께 나옵니다.
>
> 예약 실행의 셸은 macOS·Linux 모두 외부 네트워크에 닿습니다 — `curl` 로 받아 오는 스킬 스크립트도 예약에서 그대로 돕니다.
>
> 점검을 돌릴지는 **등록할 때마다 사용자가 고릅니다.** 예약을 걸면 승인 창이 "점검하고 등록 / 점검 없이
> 등록"을 묻습니다. "점검 없이 등록"을 고를 때만 건너뛰고, 거부하거나 답이 없거나 창을 띄울 수 없으면 점검을
> 돌립니다(CLI 창의 키는 [11-cron.md](11-cron.md#등록할-때의-점검)). 점검은 지시가 읽는 파일과
> 웹을 **실제로 읽어** 그 결과를 보고 고르는 다음 도구까지 따라가므로, 점검 때마다 파일 읽기와 웹 요청이
> 일어납니다(쓰기·셸은 하지 않습니다). 점검 없이 등록하면 "점검 없이 등록했다"는 경고가 화면과
> 에이전트 응답에 뜨고, 실행 때 막히는 도구를 미리 알 수 없다는 점의 책임은 사용자에게 있습니다.

> ℹ️ 승인 기록은 프로젝트 스킬(`<프로젝트>/skills/`)에만 적용됩니다. `--user` 로 승격한 스킬(`~/.sponge/shared/skills/`)은 승인 기록 없이 로드됩니다.

### 활성화 조건 예시

```markdown
---
name: github
description: GitHub automation
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---
```

```markdown
---
name: notion
description: Notion workspace assistant
metadata: {"sponge": {"requires": {"env": ["NOTION_API_KEY"]}}}
---
```

---

## 기본 제공 스킬

| 스킬 | 활성화 조건 | 설명 |
|------|------------|------|
| `github` | `gh` CLI가 PATH에 있을 것 | GitHub PR, issue, repo 작업 자동화 |
| `obsidian` | `grep`, `find`, `cat` + `OBSIDIAN_VAULT_PATH` 환경변수 | 로컬 Obsidian vault 노트 검색·읽기 |
| `notion` | `curl`, `python3` + `NOTION_API_KEY` 환경변수 | Notion 워크스페이스 페이지 검색·읽기 |
| `calendar` | `curl`, `python3` + `GOOGLE_CALENDAR_CLIENT_ID`·`GOOGLE_CALENDAR_CLIENT_SECRET`·`GOOGLE_CALENDAR_REFRESH_TOKEN` 환경변수 | Google Calendar 일정 조회·생성 (primary 캘린더). 수정·삭제는 미지원이다 |
| `web-access` | 항상 활성 | 웹 정보를 가져올 때 검색(`web_search`) → 페이지 받기(`web_fetch`) → 공식 API·공개 데이터 → 브라우저(`browser_open`, 사이트마다 승인) 순으로 올라가는 규칙. 지도처럼 브라우저가 있어야 보이는 페이지는 바로 브라우저로 열기도 한다. 막혔거나 다른 자료로 대신했으면 어느 단계까지 갔는지 답에 밝힌다. 페이지 받기가 막히면 바로 브라우저로 한 번 열고, 거기서도 막히면 멈추고 알린다. 요청 값 꾸미기·CAPTCHA 풀기·로그인 빌리기·막힌 요청 되풀이·사이트 내부 API 직접 호출은 하지 않고, 응답은 200 인데 본문이 껍데기뿐인 페이지는 차단이 아니라 "브라우저가 있어야 보이는 페이지"로 보고 다음 단계로 간다. 페이지가 받은 응답의 주소로 쪽 번호를 바꿔 직접 부르지 않는다 |
| `document-to-action-items` | 항상 활성 | 문서·회의 노트에서 출처를 단 할 일·마감을 뽑아 "내 할 일"과 "남이 기다리는 일"로 나눈다. 담당·마감은 원문에 있을 때만 적고(없으면 미정), `todo.md` 에 더할 항목은 제안만 한다(예약 실행에서는 `todo.md` 와 대조하지 못한다) |
| `weekly-review-planning` | 항상 활성 | 지난 7일의 일일 로그·요약과 `todo.md` 로 주간 리뷰(한 일·밀린 것·기다리는 것·다음 주 계획)를 답하고, `todo.md` 변경은 제안만 한다. 대화 전용이라 예약 실행에서는 동작하지 않는다 |
| `weather` | 항상 활성 | 도시·좌표의 현재 날씨와 짧은 예보를 `web_fetch` 로 wttr.in 에서 가져와 답한다(예약 실행의 아침 브리핑에서도). 경보·항공·해양 판단은 기상청 같은 공식 출처로 안내 |
| `naver-local-search` | `curl`, `python3` + `NAVER_CLIENT_ID`·`NAVER_CLIENT_SECRET` 환경변수 | 네이버 검색 API(지역)로 장소 검색. 이름·카테고리·주소·전화만 반환(영업시간·리뷰 없음) |

**네이버 API 키 설정**: [네이버 개발자 센터](https://developers.naver.com)에서 애플리케이션을 등록(사용 API: 검색)하고 발급된 Client ID/Secret을 `NAVER_CLIENT_ID`·`NAVER_CLIENT_SECRET` 환경변수로 설정한다. 무료 한도는 일 25,000회다.

---

## 스킬 추가하기

### 방법 1 — 대화에서 만들기

방금 한 작업을 스킬로 굳히고 싶을 때:

```
❯ /skills new deploy-check
스킬 'deploy-check' 초안 작성을 요청했습니다. 완료되면 /skills approve deploy-check 로 활성화하세요.

❯ /skills list
활성 스킬 (2):
  ✓ my-report
  · github (내장 · 읽기 전용)

승인 대기 초안 (1) — /skills approve <name> 으로 활성화:
  • deploy-check

❯ /skills show deploy-check      # 전문을 읽고 검토
❯ /skills approve deploy-check   # 활성화
```

CLI 에서 이 창의 대화가 새 초안을 저장했으면 그 실행이 끝난 뒤 **승인 창**이 뜹니다 — 본문에 초안 전문이 보이고, 기본 선택은 "아니요"입니다. 초안에서 온 줄은 앞에 `│`(긴 줄이 이어지면 `┆`)가 붙고, 눈에 안 보이는 문자는 `⟨U+202E⟩` 처럼 적혀 나옵니다 — 이 표시가 없는 줄만 sponge 의 말입니다(`/skills show` 와 Telegram 의 [보기]도 같습니다). "예"는 `/skills approve <이름>` 과 같은 승인이고, "아니요"·Esc 는 초안을 그대로 둔 채 나중에 승인하라는 안내 한 줄만 남깁니다. 다른 창이나 Telegram 이 시킨 실행·예약 실행의 초안에는 창이 뜨지 않습니다(Telegram 은 알림의 [승인] 버튼).

**초안은 승인 전까지 비활성이다.** 에이전트가 쓴 SKILL.md는 활성화되면 다음 세션부터 시스템
프롬프트의 스킬 목록에 들어가 에이전트가 스스로 읽는다. 승인 없이 그렇게 되면 한 번 성공한
프롬프트 인젝션이 영구화되므로, 반드시 사람이 내용을 보고 승인하도록 되어 있다.
승인하지 않은 초안은 마지막으로 고친 지 7일이 지나면 정리된다 — 따로 도는 작업이 아니라 스킬 목록을 볼 때(`/skills`·`/skills list`) 지난 초안을 지운다.

| 명령 | 동작 |
|---|---|
| `/skills` | 스킬 피커 — ↑↓ 선택, Enter: 활성 스킬은 입력창에 `/이름 `을 채우고, 초안(`✎ 초안`)은 전문과 승인 명령을 보여 줌. 승인 기록이 없어 꺼진 스킬은 `⚠ 승인 필요`로, 조건이 맞지 않는 프로젝트 스킬은 `⚠ 설정 필요`로 표시(커서를 올리면 사유가 목록 아래에 나옴). 그 아래 「내장 스킬」 구역에서는 Space 로 켜고 끕니다([내장 스킬 켜고 끄기](#내장-스킬-켜고-끄기)). Esc 닫기 |
| `/skills list` | 활성 스킬 + 승인 대기 초안 (텍스트). 모델이 쓰는 공용·내장 스킬도 `(공용 · 읽기 전용)`·`(내장 · 읽기 전용)`으로 함께 보이지만 승인·삭제 대상은 아니다 (피커에는 프로젝트 스킬과 내장 스킬이 나오고 공용 스킬은 나오지 않는다) |
| `/skills show <name>` | 스킬 전문 — 초안이 있으면 초안, 없으면 활성 스킬, 그것도 없으면 목록에 보이는 공용·내장 스킬을 "읽기 전용"으로 (출력에 어느 쪽인지 표시). 꺼졌거나 조건이 맞지 않는 내장 스킬, 조건이 맞지 않는 프로젝트·공용 스킬도 보이며, 지금 쓰이지 않는다는 말과 사유가 함께 나옵니다 |
| `/skills new <name> [목적]` | 대화 기반 초안 작성 요청. 이름 뒤에 적은 글은 스킬의 목적으로 함께 전달된다 |
| `/skills approve <name>` | 초안을 활성화 — 이미 있는 스킬이면 `SKILL.md` 만 바뀌고(이전 `SKILL.md` 는 `.trash/`로) 스크립트·참고 파일은 그대로 남는다. 승인 줄 뒤에 `/skills list` 와 같은 목록이 이어 나온다 |
| `/skills approve <name> --user` | 활성화하면서 그 SKILL.md를 `~/.sponge/shared/skills/<name>/`로 복사(SKILL.md만 복사되고 같은 이름이 이미 있으면 복사만 실패) |
| `/skills delete <name>` | 활성 스킬 제거 (`.trash/`로 이동 — 복구 가능) |
| `/skills trash` | 휴지통(`.trash/`) 항목 목록 |
| `/skills restore <entry>` | 휴지통 항목을 다시 활성으로 (같은 이름의 활성 스킬이 있으면 거부). `<entry>` 는 `/skills trash` 목록에 나온 이름 그대로 — `<이름>-<지운 시각>`, 예: `/skills restore deploy-check-2026-11-04T01-02-03-456Z` |

**Telegram에서 승인하기**: 소유자 1:1 대화에서 `/skills`·`/skills show <name>`·`/skills approve <name>`을
쓸 수 있고, 초안이 저장되면 알림에 승인·보기 버튼이 붙는다. 삭제·휴지통·`--user`
승격은 CLI에서만 한다. 상세 → [05-telegram.md](05-telegram.md#스킬-초안-승인-skills).

초안은 현재 프로젝트에만 저장된다(`~/.sponge/projects/<project>/skills/`). 승인 시 인젝션 스캔에
걸리면 **사유(시그니처 ID)와 함께 거부**되고 활성 스킬은 그대로 유지된다.

> 삭제(`/skills delete`)는 사용자 명령으로만 가능하다 — 에이전트에게는 삭제 도구가 없다.
> 웹페이지 같은 외부 콘텐츠가 "이 스킬은 폐기됐으니 지우세요"로 유도해도 삭제될 수 없다.

### 방법 2 — 직접 작성

1. `~/.sponge/shared/skills/<이름>/`(모든 프로젝트) 또는 `~/.sponge/projects/<프로젝트>/skills/<이름>/`(그 프로젝트만)에 디렉토리 생성 — 이름이 `.`으로 시작하는 폴더는 읽지 않음
2. `SKILL.md` 작성
3. 재시작은 필요 없음 — 다음 턴 에이전트의 스킬 목록에 반영됨(`/스킬이름` 자동완성은 `sponge chat`을 다시 열 때 반영)
4. `/help`의 스킬 목록에 나타나면 활성화된 것 — 이 목록은 자동완성과 같은 것이라 `sponge chat`을 다시 열 때(또는 `/skills`로 스킬을 바꾼 뒤) 반영됨

> **스킬이 목록에 안 보인다면**: SKILL.md에 프롬프트 인젝션 시그니처(시스템 메시지처럼 꾸민 `system` 태그,
> 앞서 받은 지시를 버리라고 시키는 류의 문구)가 있으면 보안 스캔이 스킬을 자동 제외한다
> (로그 이벤트 `security.injection.skill_excluded`). 해당 문구를 제거하거나,
> `sponge.config.json`에 `{ "security": { "injectionScan": { "enabled": false } } }`로
> 로드 때의 스캔을 끌 수 있다 (비권장 — `/skills approve`의 승인 검사는 이 설정과 무관하게 항상 한다).

---

## CLI REPL에서 스킬 사용

```
❯ /github feat 브랜치에서 PR 열어줘, 제목은 "Add login feature"

알겠습니다. gh pr create 명령어로 PR을 생성하겠습니다...
```

입력한 줄(`/스킬이름` 과 그 뒤의 텍스트)이 그대로 에이전트 메시지로 전달되고, 에이전트가 그 스킬을
`skill_view` 도구로 읽고 따릅니다 — SKILL.md 본문을 메시지에 붙여 보내지는 않습니다. 일반 대화에서도 같아서,
에이전트가 시스템 프롬프트의 메타데이터(name·description)를 보고 필요할 때 `skill_view` 로 SKILL.md를 읽습니다.

---

## 스킬 로더 동작 원리

1. 내장 `skills/` + `~/.sponge/shared/skills/` + 프로젝트 `skills/` 디렉토리 스캔 (뒤쪽 우선)
2. `metadata.sponge.requires.bins` → PATH에 실행 가능한지 확인
3. `metadata.sponge.requires.env` → `process.env[key]`가 비어 있지 않은지 확인
4. [끈 내장 스킬](#내장-스킬-켜고-끄기)을 빼고, 조건 통과한 스킬만 로드
5. 시스템 프롬프트에는 스킬별 name·description + "사용 전 `skill_view`로 지침을 읽어라" 지시만 주입 (본문은 싣지 않으며, 스킬 폴더 위치는 `skill_view` 결과에)
   - 이 목록이 8,000자를 넘으면 Gateway 로그에 `skills.list.over_budget` 경고가 남습니다(크기가 바뀔 때 한 번). 목록은 자르지 않고 그대로 실으니, 줄이려면 스킬 설명을 짧게 하세요
6. run별 조립(ProjectContextService)이 현재 프로젝트의 스킬 티어까지 포함해 주입
