# 설치 및 환경 설정

## 필수 환경

| 항목 | 버전 |
|------|------|
| macOS (Mac 에서 쓸 때) | **≥ 15.2** — 더 낮으면 [파일 도구가 동작하지 않습니다](09-troubleshooting.md#파일-도구가-macos-152-이상이-필요하다고-함) |
| Node.js | **≥ 22.12.0** |
| pnpm | 10.23.0 (저장소를 받아 돌릴 때만) |

```bash
sw_vers -productVersion   # Mac: 15.2 이상 확인
node --version   # v22.12.0 이상 확인
pnpm --version   # 10.x 확인 (저장소를 받아 돌릴 때만)
```

버전이 낮다면:

```bash
nvm install 22 && nvm use 22
# 또는
fnm install 22 && fnm use 22
```

Linux 에서 bash 도구의 셸 격리(bubblewrap)는 실제 Linux 환경에서 확인했습니다. 다만 Gateway 서비스 등록(systemd)은 구현돼 있지만 실제 Linux 환경에서는 아직 확인하지 못했으니, 문제가 있으면 알려 주세요.

---

## 설치 및 실행

```bash
npm i -g sponge-agent
```

`sponge` 명령이 전역으로 깔립니다. `which sponge` 로 확인한 뒤 아래 "실행" 으로 넘어가세요.

### 저장소를 받아 돌리기 (개발용)

저장소를 받아 직접 돌리려면 의존성을 설치하고 전역 커맨드를 등록합니다:

```bash
pnpm install
```

`sponge` 명령을 어느 디렉토리에서든 사용하려면 한 번만 실행합니다:

```bash
pnpm link --global
```

등록 후 확인:

```bash
which sponge   # ~/.local/share/pnpm/sponge 또는 ~/Library/pnpm/sponge
```

> 전역 등록 없이 **프로젝트 디렉토리 안**에서는 `pnpm chat` / `pnpm run setup`으로 동일하게 실행할 수 있습니다(`pnpm setup`은 pnpm 자체 명령이라 위자드가 뜨지 않습니다).

### 실행

Gateway 자동 시작 + 설정 확인 + CLI 연결을 한 번에:

```bash
sponge chat
```

처음 실행하면 쓸 수 있는 공급자 환경변수가 없고 설정도 끝나지 않았을 때 설치 위자드가 자동으로 뜹니다. 환경변수는 공급자 API 키와 `CLAUDE_CODE_PROVIDER=1`이 해당하며, 설정 파일에서 `enabled: false`로 끈 공급자의 키는 세지 않습니다. [`sponge secret`](#비밀-값-보관-sponge-secret)으로 공급자 키를 보관해 두었어도 설정이 끝난 것으로 봅니다(키체인이 잠겨 읽지 못할 때도 같습니다). 위자드만 따로 실행하려면:

```bash
sponge setup
sponge project new <name> [설명]   # 프로젝트를 바로 생성
```

프로젝트가 하나도 없는 상태에서 터미널로 `sponge chat`을 처음 열면 첫 프로젝트를 어떻게 만들지 묻습니다:

```
[1] 가볍게 — 바로 시작 (일상 프로젝트 자동 생성)
[2] 제대로 — 이름을 정해 만들고, 대화하며 설정 채우기
```

답으로 받는 것은 Enter(= 1)·`1`·`2`뿐입니다. 다른 입력(미리 친 슬래시 명령 등)은 선택으로 치지 않고 안내한 뒤 같은 질문을 다시 합니다. `2`를 고르면 프로젝트 이름을 물어 바로 만들고, 채팅 화면이 뜨면 입력 없이도 에이전트가 설정 초안을 쓰기 시작합니다(`/project new`와 같습니다). 이름이 규칙에 맞지 않으면 가볍게 시작합니다. 프로젝트 이름은 영문 소문자와 숫자로 쓰고, `_`는 글자 사이에 하나씩만 넣을 수 있습니다(64자까지, 예: `my_blog`). `skills`는 사용자 스킬 폴더와 겹쳐 프로젝트 이름으로 쓸 수 없습니다.

프로젝트 목록 파일(`state/projects.json`)을 읽을 수 없을 때는 프로젝트가 없는 것으로 치지 않습니다 — 이 질문을 건너뛰고 읽을 수 없다는 한 줄(파일 경로 포함)만 보여 줍니다. 파일은 그대로 두니 고치거나 사본으로 되돌린 뒤 다시 여세요. Telegram 의 `/project`·`/structure`·`/project delete` 도 같은 경우 "등록된 프로젝트가 없습니다"·"알 수 없는 프로젝트" 대신 읽을 수 없다고 답하고, 채팅방의 첫 메시지도 `daily` 프로젝트를 만들려 하지 않고 같은 안내로 끝납니다(`sponge chat` 은 접속 때 그 안내를 보여 줍니다).

위자드의 첫 화면은 **언어 선택**(`English`·`한국어`)입니다. 기본 선택은 운영체제 언어를 따르고(한국어면 `한국어`, 그 밖은 `English`), 고른 값은 설정 파일의 `language`에 저장됩니다. 다시 `sponge setup`을 실행하면 저장된 값이 기본 선택입니다. Telegram 채널의 안내 문구와 `sponge chat` 대화 화면(승인 창·선택기·상태 표시줄·슬래시 명령 응답), `sponge` 명령 출력(`--help`, `sponge gateway …`, `sponge project new`, 첫 프로젝트 안내), 설치 위자드의 나머지 화면, `/grants` 표·`/usage` 화면과 오류 안내, 보안 경고·예약 알림·실행 실패 같은 화면 밖 알림은 이 선택을 따릅니다 — 위자드는 언어를 고른 다음 화면부터 바로 바뀝니다. 설정 파일이 없거나 읽을 수 없으면 운영체제 언어를 따릅니다. 에이전트의 답변도 이 언어로 나옵니다(대화에서 다른 언어를 분명히 요청하면 그쪽을 따릅니다). 프로젝트 파일의 제목 줄과 로그는 언어와 무관하게 영어입니다.

API 키를 넣고 넘어갈 때 Anthropic·OpenAI·Google 키는 그 업체에 맞는 키인지 확인합니다. 업체가 거절한 키면 같은 화면에서 이유를 보여 주고 다시 입력받습니다 — 저장돼 있던 키를 그대로 둘 때도 같습니다. 네트워크에 닿지 않거나 확인할 수 없는 업체면 경고만 보여 주고 넘어갑니다.

도구 설정 다음에는 **내장 스킬**을 고릅니다(도구 → 내장 스킬 → 채널). 기본은 전부 켜짐이고, `[ ]` 로 바꾼 것만 끈 것으로 저장합니다. 다시 `sponge setup`을 실행해도 CLI 에서 끈 값은 그대로 남습니다. 실행 파일이나 환경 변수가 없는 스킬은 `[-]` 가 보이고(커서를 올리면 목록 아래에 사유가 나옵니다) Space 로 바뀌지 않습니다 — 이 판정은 setup 을 돌린 셸 기준이라 상시 모드 서비스의 환경과 다를 수 있습니다. 표시의 뜻과 끈 효과 → [06-skills.md](06-skills.md#내장-스킬-켜고-끄기)

위자드는 마지막에 **Gateway 실행 방식**을 묻습니다 — 세션 모드(`sponge chat`을 여는 동안만) 또는 상시 모드(OS 서비스로 등록). Telegram을 켰고 이 기기에서 OS 서비스를 쓸 수 있으면 상시 모드가 기본으로 골라져 있습니다(이미 서비스로 등록돼 있으면 항상 상시 모드가 기본). 확인 화면에서 Enter를 누르면 설정을 저장하고 고른 방식을 적용한 뒤, 실행 방식·Gateway 상태·끄는 명령을 보여 줍니다. 자세한 내용 → [03-gateway.md](03-gateway.md#setup에서-실행-방식-고르기)

`sponge chat`이 연 위자드가 설정을 저장하지 못하고 끝나면(대화형 터미널 없음·취소·오류) 이유를 알리고 종료 코드 1로 끝납니다 — 첫 프로젝트를 묻지 않고 Gateway도 시작하지 않습니다. 다시 실행하면 위자드가 다시 열립니다.

색을 256개 이상 쓰고 폭이 72칸 이상인 터미널에서는 환영 화면에 sponge 캐릭터가 손을 흔들고, 결과 화면에는 적용 결과에 따라 웃거나 우는 얼굴이 함께 나옵니다. 그 밖의 터미널(`NO_COLOR` 포함)에서는 글자만 나오며, 내용은 같습니다.

전체 서브커맨드:

| 커맨드 | 설명 |
|--------|------|
| `sponge chat` | 설정 확인 → Gateway 자동 기동 → CLI 연결 (기본 사용법) |
| `sponge setup` | 설치 위자드만 실행 (API 키 · 모델 · 도구 · 내장 스킬 · 채널 · Gateway 실행 방식 · 키 보관 자리) |
| `sponge project new <name> [설명]` | 프로젝트를 바로 생성 — 설명은 하는 일(Identity)로 들어가고, 나머지 설정은 `sponge chat`에서 `/project use <name>`으로 들어가 에이전트와 함께 채웁니다 |
| `sponge gateway status\|start\|stop\|restart` | Gateway 상태 조회·시작·종료·재시작 ([03-gateway.md](03-gateway.md#관리-명령)) |
| `sponge gateway install\|uninstall` | Gateway를 OS 서비스로 등록·제거 — 등록하면 상시 모드 ([03-gateway.md](03-gateway.md#상시-실행-os-서비스)) |
| `sponge secret set\|list\|rm` | API 키·봇 토큰·검색 키를 가려진 입력으로 보관·조회·삭제 ([비밀 값 보관](#비밀-값-보관-sponge-secret)) |
| `sponge security audit` | 보안 감사 — 아래 참고 |
| `sponge doctor` | 내 글에 적힌 없는 도구 이름, 설정 파일의 틀린 항목, 읽지 못하는 파일, 실행 중인 Gateway 가 알리는 문제를 점검 — 아래 참고 |
| `sponge --version` · `sponge -v` | 설치된 버전을 한 줄로 출력하고 끝납니다 — 설치본은 `0.1.0` 같은 버전, 소스 폴더는 커밋이 붙은 값 |
| `sponge` | 사용법 출력 |

`sponge` 명령은 내부적으로 `tsx`로 `.ts` 파일을 직접 실행하므로 빌드(`dist/`) 없이 소스 수정이 즉시 반영됩니다.

#### `sponge security audit`

파일 권한·Gateway 설정·config 시크릿·hook 파일을 점검합니다. 읽기만 합니다 — 어떤 플래그를 주어도 파일을 고치지 않습니다.

```bash
sponge security audit                 # 사람이 읽는 형식
sponge security audit --how-to-fix    # 고치는 방법도 함께 출력
sponge security audit --json          # 기계 판독용 (고치는 방법은 늘 들어 있습니다)
```

종료 코드로 결과를 알 수 있어 CI 에서 게이트로 쓸 수 있습니다.

| 종료 코드 | 뜻 |
|---|---|
| `0` | 모두 점검했고 심각한 발견이 없습니다. 경고·정보는 있을 수 있습니다 |
| `1` | 심각한(critical) 발견이 있습니다 — 점검하지 못한 것이 함께 있어도 1 입니다 |
| `2` | 심각한 발견은 없지만 점검하지 못한 것이 있습니다 — 안전하다는 뜻이 아닙니다 |

심각은 **지금 다른 사람이 닿을 수 있다**는 뜻입니다: 다른 사용자가 읽거나 쓸 수 있는 설정 파일(`fs.config-world-readable`·`fs.config-world-writable`)과 그 안의 키, 그룹이나 다른 사용자가 쓸 수 있는 hook 파일(`hook.world-writable`), 토큰 없이 이 컴퓨터 밖에 연 Gateway(`gateway.non-loopback-bind`). 토큰이 있는 외부 바인드는 경고입니다.

설정 파일에 적힌 API 키·토큰 모양의 값은 `config.plain-secret` 으로 알립니다. 나만 읽고 쓸 수 있는 설정 파일이면(`sponge setup` 이 이 권한으로 저장합니다) 경고이고 종료 코드를 바꾸지 않습니다. 파일이 다른 사용자에게 열려 있으면 심각입니다. 키는 그 값이 든 `providers.<공급자>.apiKey` 칸의 공급자 이름으로 부르고, 어느 공급자의 키인지 모르면 `api_key` 로만 알립니다. 업체·Telegram·검색 키는 `sponge setup` 을 다시 실행하면 [보관 자리](#비밀-값-보관-sponge-secret)로 옮겨지고 설정 파일에서 지워집니다. 설정 파일에 두는 동안은 나만 읽게(권한 600) 유지하고 백업이나 공유에 넣지 마세요. 파일이 열려 있었다면 먼저 `chmod 600` 을 실행하고, 이미 다른 사람이 읽었을 수 있으면 키를 다시 발급받으세요.

[보관한 비밀 값](#비밀-값-보관-sponge-secret)은 보관 목록과 파일만 보고 점검합니다(키체인은 읽지 않습니다). 전용 파일에 값이 있으면 경고 `secrets.plain-file`, 그 파일이 다른 사용자에게 열려 있으면 심각 `secrets.file-permissions`, 보관한 키가 설정 파일에도 남아 있으면 경고 `secrets.config-unused`, 보관하지 않은 키가 설정 파일에 있고 키 모양이 아니어서 `config.plain-secret` 이 잡지 않으면 경고 `secrets.config-plain`, 목록이나 파일을 읽지 못하면 경고 `secrets.unreadable`(점검하지 못한 것)입니다.

데이터 폴더(`~/.sponge`)와 그 아래 `config/`·`projects/`·`shared/` 에 그룹이나 다른 사용자가 접근할 수 있으면 폴더마다 경고 `fs.data-dir-permissions` 를 냅니다(`state/` 와 `state/projects/` 는 `fs.state-dir-permissions`·`fs.sessions-dir-permissions`). sponge 는 이 폴더들을 나만 접근하게(권한 700) 만들고, 전에 넓게 만들어진 폴더는 Gateway 가 시작할 때 좁힙니다. 심볼릭 링크로 둔 폴더는 좁히지 않으니 안내대로 `chmod 700` 을 직접 실행하세요.

파일·폴더가 없는 것과 확인하지 못한 것은 구별합니다. 권한 문제처럼 없는 것 말고 다른 이유로 확인하지 못하면 경고(`fs.path-unreadable`, hook 파일과 hooks 폴더는 `hook.unreadable`)에 오류 코드와 경로를 보여 줍니다 — 그 항목의 권한은 점검되지 않은 것이고, 심각한 발견이 없으면 종료 코드는 2 입니다.

설정 파일을 읽지 못하거나 내용이 깨졌으면(JSON 문법 오류, 객체가 아닌 JSON) 경고 `config.unreadable` 에 이유와 경로를 보여 주고 종료 코드 2 로 끝납니다. 이때는 설정에 든 평문 비밀값과 Gateway 설정을 검사하지 않습니다 — 설정 파일을 고친 뒤 다시 실행하세요. 환경 변수만으로 알 수 있는 위험 하나는 그래도 봅니다 — `SPONGE_HOST` 가 loopback 밖 주소인데 `SPONGE_GATEWAY_TOKEN` 이 없으면(빈 값 포함) 심각 `gateway.non-loopback-bind` 를 함께 내고 종료 코드 1 로 끝납니다. 설정 파일에 `gateway.authToken` 을 적어 두었어도 읽지 못하는 동안은 셈에 넣지 않습니다.

보고서의 머리·요약 줄과 모든 발견의 설명·수정 방법 문구는 설정한 언어를 따릅니다(`--json` 출력의 `message`·`remediation` 도 같습니다). 발견의 `checkId`·`severity` 값과 종료 코드는 언어와 무관합니다.

#### `sponge doctor`

설정 파일·프로젝트 목록·읽기 전용으로 둔 파일·실행 중인 Gateway 에 문제가 있는지 한 번에 점검합니다. 여러분이 써 둔 예약 지시문·스킬·기억에 sponge 에서 없어진 도구의 이름이 있으면 무엇으로 바꾸면 되는지도 알려 줍니다 — 그런 예약은 없는 도구를 부르다 실패합니다. 무언가 이상할 때 실행해 보세요.

```bash
sponge doctor
```

- **보는 곳**: 모든 프로젝트가 함께 읽는 공용 스킬(`shared/skills/`)과 설정 파일(`sponge.config.json`)의 `cron.jobs` 예약 지시문, 그리고 프로젝트마다 예약 지시문, 프로젝트 스킬의 `SKILL.md`, `memory.md`. 지난 기록(일일 기록·요약·대화 기록)은 지나간 일이라 보지 않습니다.
- **출력**: 걸린 곳마다 `프로젝트(공용 출처는 "공용") · 파일(또는 예약 이름) · 줄 · 없어진 이름 → 대신 쓸 방법` 한 줄. 없으면 "문제 없음" 한 줄.
- **설정 파일 점검**: `sponge.config.json` 의 `providers`·`channels.telegram` 항목에 값의 종류가 틀린 칸이 있으면(예: `apiKey` 를 따옴표 없는 숫자로 적음) `파일 · 위치 — 값의 종류가 틀려 이 항목을 건너뜁니다` 한 줄로 알려 줍니다. Gateway 는 그 항목을 건너뛰고(꺼진 것으로 봅니다) 시작 로그에도 같은 위치를 남깁니다. 값은 출력하지 않습니다. 고친 뒤 Gateway 를 다시 시작하세요. 설정 파일 전체를 쓸 수 없으면(JSON 문법 오류, 또는 `[]` 처럼 객체가 아닌 JSON) `공용 · config/sponge.config.json — 읽지 못했습니다: <이유>` 한 줄로 알립니다. 이유에는 파일 내용을 싣지 않습니다(문법 오류는 위치만).
- **프로젝트 목록 점검**: 프로젝트 목록 파일(`state/projects.json`)이 깨졌거나 형식이 틀리거나, 권한·폴더 문제로 열지 못해 읽을 수 없으면 파일 경로와 함께, 그동안 모든 프로젝트의 증류·보존 정리·놓친 알림 보관이 멈춰 있다는 줄을 보여 줍니다. 파일은 건드리지 않습니다 — 직접 고치거나 백업에서 되돌리면 Gateway 를 다시 시작하지 않아도 저절로 다시 돕니다.
- **읽기 전용 파일 점검**: 더 새 sponge 가 썼거나, 이 버전이 모르는 칸이 있거나, 옛 판인데 옮기지 못해 읽기 전용으로 두는 파일(설정 파일 포함)이 있으면 Gateway 기동 알림과 같은 문장으로 파일 경로를 보여 줍니다. 파일은 건드리지 않습니다. 뜻과 할 일은 [문제 해결](09-troubleshooting.md#더-새-sponge-가-쓴-파일을-읽기-전용으로-둡니다라는-알림이-뜸)에 있습니다. 상태 폴더를 확인하지 못하면 `읽지 못했습니다` 줄로 알립니다.
- **브라우저 줄**: 점검 끝에 프로젝트 브라우저 도구가 쓸 Chrome 을 찾았는지(`Chrome 을 찾았습니다 — <경로>`), 못 쓴다면 그 이유(Chrome 없음·화면 없음·지원하지 않는 운영체제)를 한 줄로 보여 줍니다. 이 줄은 결과나 종료 코드에 영향을 주지 않습니다.
- **실행 중인 Gateway 의 알림**: Gateway 가 떠 있으면 그 Gateway 가 알리는 문제(대화 기록·세션 파일·예약 마지막 실행 기록 같은 저장소의 쓰기 실패, 깨졌거나 읽지 못한 파일 등)도 `실행 중인 Gateway 가 알리는 문제:` 아래에 보여 줍니다. 위에서 이미 보여 준 프로젝트 목록·읽기 전용 파일 알림은 되풀이하지 않습니다. Gateway 가 꺼져 있거나 다른 빌드라 묻지 못하면 `ℹ️ 실행 중인 Gateway 에 묻지 못해 …` 한 줄만 나오고 종료 코드는 바뀌지 않습니다.
- **고치지 않습니다** — 읽기만 합니다. 안내대로 파일을 직접 고치세요. 예약 지시문은 대화에서 그 예약을 고쳐 달라고 하면 됩니다.
- 걸린 곳·읽지 못한 파일·틀린 설정 항목·읽기 전용으로 두는 파일·실행 중인 Gateway 가 알리는 문제가 있으면 exit code 1, 없으면 0. 브라우저 줄은 이 값에 영향을 주지 않습니다.
- 도구는 이름만 찾습니다 — 도구의 동작을 잘못 설명한 문장은 잡지 못합니다.

#### 개발 중 컴포넌트 단독 실행

Gateway와 CLI를 별도 터미널에서 각각 실행할 수 있습니다 (개발·디버그 용도):

```bash
pnpm gateway   # Gateway 서버만 시작 (터미널 1)
pnpm cli       # CLI REPL만 연결 (터미널 2)
```

### 프로덕션 모드 (저장소를 받아 돌릴 때만)

저장소 클론에서만 됩니다 — npm 으로 설치한 꾸러미에는 빌드 설정과 TypeScript 가 들어 있지 않으니 `sponge chat`·`sponge gateway` 를 쓰세요.

```bash
pnpm build   # dist/ 디렉터리 생성

# Gateway / CLI 분리 실행 (sponge chat은 빌드와 무관하게 소스를 실행합니다)
node dist/entrypoints/gateway/index.js   # Gateway 서버 (터미널 1)
node dist/entrypoints/cli/index.js       # CLI REPL (터미널 2)
```

---

## 비밀 값 보관 (`sponge secret`)

API 키·Telegram 봇 토큰·검색 키를 설정 파일에 평문으로 두지 않고 따로 보관합니다. macOS 는 로그인 키체인이 기본입니다.

```bash
sponge secret set provider.anthropic   # 가려진 입력으로 값을 묻습니다
sponge secret list                     # 이름·자리·상태·지금 쓰이는 값의 출처 (값은 보여 주지 않습니다)
sponge secret rm provider.anthropic    # 무엇이 멈추는지 보여 주고, 확인을 받은 뒤 지웁니다
```

| 이름 | 값 |
|---|---|
| `provider.<공급자>` | API 키를 쓰는 공급자의 키 — `anthropic`·`openai`·`google`·`openrouter`·`deepseek`·`groq`·`together`·`fireworks`·`minimax`·`kimi-coding` |
| `telegram.bot-token` | Telegram 봇 토큰 |
| `search.brave` | Brave 웹 검색 키 |

- **넣는 길은 터미널의 가려진 입력뿐입니다.** 명령줄 인자·파이프·스크립트로는 받지 않고, 값을 꺼내 보여 주거나 내보내는 명령은 없습니다. 값은 공백 없는 영문·숫자·기호 1024자까지이고, 앞뒤 공백과 줄바꿈은 떼고 저장합니다.
- **받는 이름은 위의 것뿐입니다.** 스킬이 쓰는 값(`NOTION_API_KEY` 등)은 지금처럼 환경 변수로 넘깁니다.
- **대화에 키를 붙여 넣지 마세요.** 붙여 넣은 글은 모델에게 전달되고 대화 기록에 남습니다. 에이전트는 저장하지 않고 이 명령을 안내하도록 지시받지만, 이미 붙여 넣었다면 그 키를 폐기하고 새로 발급받으세요.

### 어느 값이 쓰이나

**보관한 값 → 설정 파일의 값 → 환경 변수** 순서로 처음 있는 것을 씁니다. 설정에서 `enabled: false` 로 끈 공급자·Telegram 은 보관한 값이 있어도 켜지지 않습니다. 설정 파일의 키는 Gateway 가 저절로 옮기거나 지우지 않습니다 — 옮기는 것은 `sponge setup` 입니다([아래](#sponge-setup-이-키를-옮길-때)). 보관한 뒤에도 설정 파일에 같은 키가 남아 있으면 쓰이지 않는 평문 키라고 시작 로그·`sponge gateway status`·`sponge security audit` 이 알립니다. 보관하지 않은 평문 키가 남아 있으면 시작 로그(`secrets.config_value_plain`)와 `sponge security audit` 이 알립니다.

보관한 값으로 봇 토큰만 넣으면 Telegram 은 연결되지만, 소유자(`ownerId`) 등록은 `sponge setup` 에서 합니다([05-telegram.md](05-telegram.md)).

### `sponge setup` 이 키를 옮길 때

다룰 키가 하나라도 있으면 위자드는 마지막 확인 화면 앞에서 **키를 보관할 자리**(macOS 키체인 또는 전용 파일, 키체인은 macOS 만)를 묻습니다. 저장하면 새로 넣은 키와 설정 파일에 있던 키(꺼 둔 공급자·Telegram 것 포함)를 그 자리에 보관하고 설정 파일에서 지우며, 고른 자리를 `secrets.store` 에 적습니다. 이미 보관한 값도 고른 자리로 옮깁니다. 저장하기 전에 나가면 아무것도 바뀌지 않습니다.

- **보관한 키는 다시 묻지 않습니다.** `설정됨 — 그대로 두려면 Enter` 로 나옵니다. 읽지 못하는 키는 `보관됨 — 지금은 읽지 못함` 으로 나오고 그대로 지나갈 수 있습니다.
- **공급자를 빼면** 보관한 값은 남기고 `enabled: false` 를 적습니다. 다음에 다시 고르면 그 값이 돌아옵니다. 설정 파일에만 있던 키는 빼면 지워집니다. 검색 키 칸을 비우면 보관한 값도 지웁니다.
- **옮기지 못한 것은** 이름과 함께 끝에서 알립니다 — 읽지 못한 값, 보관할 수 없는 글자가 든 값, 위자드가 열린 동안 설정 파일에서 바뀐 값은 그 자리에 남습니다.
- 값을 보관하지 못하면 설정 파일은 바뀌지 않습니다. 먼저 보관된 값은 이미 쓰이며, 화면이 그 이름을 말합니다.
- 보관 목록(`state/secrets.json`)을 읽지 못하면 위자드를 시작하지 않습니다.

### 실행 중인 Gateway 에 반영되는 때

| 넣은 것 | 반영 |
|---|---|
| 쓰던 공급자의 새 키 | 다음 요청부터 |
| 처음 넣는 공급자의 키 | `sponge gateway restart` 뒤 |
| Telegram 토큰 | 30초 안에 새 토큰으로 연결 |
| 검색 키 | 30초 안에 알아채고, 새로 여는 대화부터 |

### 보관 자리

설정 파일 맨 위의 `secrets.store` 로 새로 넣는 값의 자리를 정합니다 — `"keychain"`(macOS 기본) 또는 `"file"`(그 밖의 OS 기본).

```json
{ "secrets": { "store": "file" } }
```

- **키체인**: 항목의 서비스 이름은 `sponge-agent:<데이터 폴더 실제 경로>` 입니다. 데이터 폴더마다 따로라서, 폴더를 옮기거나 다른 컴퓨터로 복사하면 값을 다시 넣어야 합니다. 데이터 폴더를 지워도 키체인 항목은 남으니 먼저 `sponge secret rm` 으로 지우세요.
- **전용 파일**: `~/.sponge/state/secret-values.json` 에 나만 읽게(권한 600) 둡니다. **암호화하지 않습니다** — Gateway 시작 로그와 `sponge security audit` 이 알립니다.
- 자리를 바꾼 뒤 `sponge secret set` 으로 다시 넣거나 `sponge setup` 에서 새 자리를 고르면 옮겨집니다.

### 값을 읽지 못할 때

키체인이 잠겨 있거나 파일이 깨져 값을 읽지 못해도 Gateway 는 뜹니다. 설정 파일이나 환경 변수에 값이 있으면 그것을 쓰고, 없으면 그 값이 필요한 기능만 멈춥니다. `sponge gateway status`·`sponge chat` 접속 안내·Telegram 소유자 알림이 어느 값인지 알려 줍니다. 잠금을 풀면 다시 시작하지 않아도 이어집니다. 보관 목록(`state/secrets.json`)이 깨진 경우에는 파일을 고친 뒤 Gateway 를 다시 시작하세요. 목록에는 있는데 값이 비어 있다고 나오면 `sponge secret set` 으로 다시 넣습니다.

**예전 버전으로 되돌리면** 그 버전은 보관한 값을 읽지 못합니다(`sponge setup` 이 옮긴 키도 같습니다). 키를 설정 파일이나 환경 변수에 다시 넣어야 합니다.

---

## 환경 변수

### API 키 (최소 1개 필수)

| 변수 | 설명 |
|------|------|
| `ANTHROPIC_API_KEY` | Anthropic API 키 (Claude 모델 사용 시) |
| `OPENAI_API_KEY` | OpenAI API 키 (GPT 모델 사용 시) |
| `GOOGLE_API_KEY` | Google API 키 (Gemini 모델 사용 시) |
| `OPENROUTER_API_KEY` | OpenRouter API 키 (게이트웨이 — 모델은 `openrouter:<모델>`) |
| `DEEPSEEK_API_KEY` | DeepSeek API 키 |
| `GROQ_API_KEY` | Groq API 키 (모델은 `groq:<모델>`) |
| `TOGETHER_API_KEY` | Together AI API 키 (모델은 `together:<모델>`) |
| `FIREWORKS_API_KEY` | Fireworks AI API 키 (모델은 `fireworks:<모델>`) |
| `MINIMAX_API_KEY` | MiniMax API 키 (모델은 `MiniMax-…` 그대로) |
| `KIMI_API_KEY` | Kimi Coding API 키 (모델은 `kimi-coding:<모델>`) |
| `CLAUDE_CODE_PROVIDER=1` | Claude Code CLI 공급자 활성화 (API 키 불필요, `claude` CLI 설치 필요) |

API 키가 하나도 없으면 시작 시 경고가 남습니다(터미널이 아니라 세션 모드는 `gateway-boot.log`, 상시 모드는 `daemon.log`에 → [09-troubleshooting.md](09-troubleshooting.md)). 최소 하나는 설정해야 에이전트가 응답합니다.
Claude Code가 설치되고 로그인돼 있으면 API 키 없이 `CLAUDE_CODE_PROVIDER=1`만으로 사용할 수 있습니다.

```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
# 또는
export OPENAI_API_KEY=sk-...
# 또는
export GOOGLE_API_KEY=AIza...
# 또는 (claude CLI 설치 시 API 키 불필요)
export CLAUDE_CODE_PROVIDER=1
```

영구 설정:

```bash
echo 'export ANTHROPIC_API_KEY=sk-ant-api03-...' >> ~/.zshrc
source ~/.zshrc
```

### 선택

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `TELEGRAM_BOT_TOKEN` | (config `channels.telegram.botToken`) | 보관한 값과 설정 파일에 봇 토큰이 없을 때 쓰는 대체값. 설정되면 Gateway 시작과 함께 Telegram 봇 활성화 |
| `PORT` | `3000` | Gateway WebSocket 서버 포트 |
| `SPONGE_DATA_DIR` | `~/.sponge` | 세션·프로필·설정 데이터 저장 경로 |
| `SPONGE_HOST` | (config `gateway.host`, 없으면 `127.0.0.1`) | Gateway 바인딩 호스트 |
| `SPONGE_GATEWAY_TOKEN` | (config `gateway.authToken`) | 원격 연결 인증 토큰. **loopback 연결은 토큰 없이 신뢰**되므로, 외부에서 붙일 때만 필요 |
| `SPONGE_WORKING_DIR` | (Gateway의 cwd) | Gateway가 쓸 작업 디렉토리. `sponge chat`이 detached gateway를 띄울 때 **자기 cwd를 주입**한다 — 직접 설정할 일은 드물다 |
| `SPONGE_DEBUG_TRANSCRIPT` | (없음) | `1`이면 transcript 디버그 로깅 활성화 |
| `BRAVE_API_KEY` | (config `tools.web.search.brave.apiKey`) | Brave 웹 검색 키. 보관한 값과 설정 파일에 키가 없을 때 쓰는 대체값 |

> API 키·Telegram 봇 토큰·검색 키는 **[`sponge secret`](#비밀-값-보관-sponge-secret)으로 보관한 값 → 설정 파일의 값(`~/.sponge/config/sponge.config.json`) → 환경변수** 순서로 씁니다.
> 환경변수는 앞의 두 곳에 그 값이 없을 때 쓰입니다. `sponge setup`에서 Telegram을 끄면 `channels.telegram`에 `enabled: false`가 기록되어, 셸에 `TELEGRAM_BOT_TOKEN`이 export돼 있어도 Telegram은 켜지지 않습니다.
> `SPONGE_HOST`·`SPONGE_GATEWAY_TOKEN`은 **환경변수가 설정 파일보다 우선**합니다(`gateway` 섹션이 폴백).
>
> **상시 모드(OS 서비스)로 등록한 Gateway는 셸 환경변수를 거의 받지 않습니다** — 서비스 정의에는 `SPONGE_DATA_DIR`·`PORT`·`PATH`만 들어갑니다. 상시 모드에서는 API 키·Telegram 봇 토큰은 `sponge setup` 이나 `sponge secret` 으로 보관하고, `gateway.host`·`gateway.authToken` 은 설정 파일에 넣으세요. `CLAUDE_CODE_PROVIDER=1` 대신 `providers.claudecode.enabled: true`를 씁니다.

---

## 데이터 디렉토리

`SPONGE_DATA_DIR` 에는 **sponge 전용 폴더**를 지정하세요. Gateway 는 시작할 때 이 폴더와 그 아래 sponge 폴더를 나만 접근하게(권한 700) 좁히므로, 홈이나 여럿이 쓰는 폴더를 지정하면 다른 사용자·그룹의 접근이 끊깁니다.

첫 실행 시 `~/.sponge/` (또는 `SPONGE_DATA_DIR`)가 자동 생성됩니다:

```
~/.sponge/
├── config/                    ← 설정
│   ├── sponge.config.json     ← API 키·기본 모델·채널·historyLimit 등 전역 설정
│   └── tool-policy.yaml       ← 도구 정책 (선택)
├── state/                     ← sponge가 쓰는 상태 — 직접 고칠 일은 거의 없습니다
│   ├── projects.json          ← 프로젝트 레지스트리 + 채팅방 바인딩
│   ├── profiles.json          ← 모델 쿨다운/가용성 상태
│   ├── secrets.json           ← sponge setup·sponge secret 으로 보관한 값의 이름·자리 (값은 없음)
│   ├── secret-values.json     ← 전용 파일에 보관할 때의 값 (암호화하지 않음)
│   ├── system-jobs.json       ← 전역 시스템 작업(상태 폴더 정리 등)의 마지막 실행 결과
│   ├── system-jobs-runs.jsonl ← 전역 시스템 작업의 실행 이력
│   ├── cache/model-cache.json ← 실시간 모델 목록 캐시
│   ├── projects/<name>/       ← 프로젝트별 상태
│   │   ├── project.json       ← 프로젝트 설정 + 영구 승인 기록
│   │   ├── sessions.json      ← 자리(세션 키)별로 지금 보는 대화
│   │   ├── sessions/*.jsonl   ← 세션별 대화 transcript
│   │   ├── conversations.json ← 대화 목록 — 통계·이름표·닫힌 시각
│   │   ├── cron.json          ← 예약 작업
│   │   ├── browser/           ← 프로젝트 브라우저의 Chrome 프로필 — 로그인 상태가 있는 곳(에이전트는 읽지 못합니다)
│   │   ├── browser-sites.json ← 브라우저가 읽은 사이트별 경험 기록
│   │   ├── browser-visits.jsonl ← 브라우저 접속 기록(`/browser history`)
│   │   ├── browser-steps/     ← 모델에게 보여 준 화면의 단계 로그(날짜 폴더, 7일 뒤 자동 삭제 — 에이전트는 읽지 못합니다)
│   │   ├── turn-pictures/     ← Telegram 으로 보낸 사진(날짜 폴더 — 7일이 지난 뒤 하루 한 번 하는 정리 때 삭제되고, 에이전트의 파일 도구는 읽지 못합니다)
│   │   ├── received-files/    ← Telegram 으로 보낸 파일(날짜 폴더 — 위와 같이 삭제되고, 에이전트는 그 파일을 받은 대화에서 `received_file` 로만 엽니다)
│   │   └── …                  ← 그 밖의 상태 파일 — 예약 실행 기록·놓친 알림·시스템 작업 기록·덮어쓰기 전 사본, 깨져서 옆으로 옮긴 파일(`*.corrupt-*`) 등
│   └── archive/<name>-<날짜>-<시각>/ ← 지운 프로젝트가 통째로 옮겨지는 곳(`home/`·`state/`·`shared/`) — 되살리는 명령은 없고, 필요하면 여기서 직접 꺼냅니다
├── logs/
│   ├── gateway.log            ← gateway 구조화 로그 (10MB 단위 rotation, 백업 2개)
│   ├── gateway-boot.log       ← 세션 모드 기동 출력
│   ├── cli.log                ← `sponge chat` 창 쪽 구조화 로그 (창 여럿이 한 파일에 덧붙임, `sponge` 명령의 경고도 여기에)
│   └── daemon.log             ← 상시 모드 기동 출력
├── run/gateway.pid            ← detached gateway PID (`sponge gateway stop`이 사용)
├── shared/                    ← 공용 구역 — 프로젝트끼리 자료를 주고받는 곳
│   ├── USER.md                ← 사용자 프로필 (모든 프로젝트가 읽음)
│   ├── <name>/                ← 그 프로젝트가 내놓은 자료 (처음 내놓을 때 생깁니다)
│   └── skills/                ← 사용자 스킬 (`~/.sponge/shared/skills/<name>/SKILL.md`)
└── projects/<name>/           ← 프로젝트 폴더 — PROJECT.md·STRUCTURE.md·todo.md·memory.md·skills/와 작업 폴더. 사용자가 남겨 달라 한 화면 찍기·저장한 응답은 `browser/screenshots/`·`browser/responses/` 에 쌓입니다
```

새 프로젝트에는 `PROJECT.md`(`## Identity` · `## Always` · `## Never` 세 헤딩 — 정체성 · 반드시 하는 것 · 절대 하지 않는 것),
`STRUCTURE.md`(이 프로젝트에 어떤 폴더가 있고 무엇을 담는지 적은 표), 제목만 있는 `memory.md`·`todo.md`가 만들어집니다.
이 파일들의 제목 줄은 언어 설정과 무관하게 영어이고, 그 아래 내용은 쓰는 언어 그대로 적으면 됩니다. 에이전트는 작업 파일을 프로젝트 폴더
바로 아래가 아니라 `STRUCTURE.md`에 적힌 폴더 안에 둡니다.

에이전트가 읽고 쓰는 곳은 **프로젝트 폴더**(`projects/<name>/`)와 **공용 구역**(`shared/` — 읽기는 전부, 쓰기는 자기 프로젝트의
폴더에만)입니다. `config/`·`state/`·`logs/`·`run/`은 에이전트가 읽을 수도 고칠 수도 없습니다 → [10-folder-access.md](10-folder-access.md)

> 에이전트 identity(`agents.list`)도 이 파일에 적습니다 → [08-agent-identity.md](08-agent-identity.md)

---

## 설정 파일 (`~/.sponge/config/sponge.config.json`)

설치 위자드가 만들지만 직접 편집해도 됩니다. 최상위 키:

| 키 | 필수 | 설명 |
|----|:----:|------|
| `version` | ✅ | 스키마 버전 — 현재 `1` |
| `providers` | ✅ | 공급자별 API 키 — `anthropic`/`openai`/`google`/`openrouter`/`deepseek`/`groq`/`together`/`fireworks`/`minimax`/`kimi-coding`은 `{apiKey}`, `claudecode`는 `{enabled: true}`, 로컬 모델 서버(`ollama`·`lmstudio`·`vllm`)는 `{enabled: true}`(아래 "로컬 모델 서버"). `openrouter`·`deepseek`·`groq`·`together`·`fireworks`·`minimax`·`kimi-coding`은 sponge가 정해 둔 추천 모델만 목록에 뜨므로, 그 밖의 모델은 `"models": ["<모델 id>"]`로 더합니다. **최소 하나는 있어야** 설치 완료로 간주됩니다. 키를 [보관한](#비밀-값-보관-sponge-secret) 공급자는 칸이 `{}` 입니다 |
| `defaultModel` | ✅ | 기본 모델 ID (`/model` 피커와 설치 위자드가 여기에 씁니다) — 기본 모델이 정해지는 순서 → [모델 고르기](#모델-고르기) |
| `models` | — | `fallbacks[]` → [모델 고르기](#모델-고르기) |
| `modelAliases` | — | `{"<별칭>": "provider:model"}` — 별칭을 특정 모델에 고정하거나 새로 만듭니다 → [모델 고르기](#모델-고르기) |
| `channels` | ✅ | `cli: {enabled: true}` 필수, `telegram: {enabled, botToken, ownerId?, inlineButtons?}` 선택 (`enabled: false`면 `botToken` 생략 가능 · 나머지 키 → [05-telegram.md](05-telegram.md)) |
| `language` | — | 표시 언어 — `"ko"` 또는 `"en"`. 위자드 첫 단계에서 고르며, 없으면 운영체제 언어를 따릅니다 |
| `historyLimit` | — | 매 LLM 호출 전 유지할 user turn 수 (기본 **20**). 토큰 누적을 막는 상한. 양의 정수만 받고, 아니면 경고 후 기본값을 씁니다. 예약 실행은 그 예약의 지난 실행을 최근 5건까지만 보내고, 이 값이 더 작으면 이 값을 따릅니다 |
| `tools` | — | `web.fetch.*`·`web.search.*` — Brave 검색 키 등 웹 도구 설정 ([07-mcp-bash.md](07-mcp-bash.md#web-도구-web_fetch--web_search)) |
| `skills` | — | `disabled` — 끈 내장 스킬의 이름 배열. `/skills on\|off` 가 여기에 쓰고, 재시작 없이 다음 턴부터 적용됩니다 → [06-skills.md](06-skills.md#내장-스킬-켜고-끄기) |
| `projects` | — | `maintenanceModel` — 증류·일일 요약·구조 점검이 함께 쓸 모델 (미설정 시 `defaultModel`). 공급자는 항상 기본 모델의 것이고, 이 값은 모델 이름만 바꿉니다 |
| `security` | — | `injectionScan.{enabled}` — 미설정 시 **활성**(fail-secure) |
| `cron` | — | 사용자 예약 설정 → [11-cron.md](11-cron.md#설정-키) |
| `gateway` | — | `host`·`authToken` — Gateway 바인딩 호스트·원격 연결 토큰(환경변수 `SPONGE_HOST`·`SPONGE_GATEWAY_TOKEN`이 우선, 위 [환경 변수](#선택)) |
| `sandbox` | — | `denyRead` — bash 커널 격리에 더할 읽기 거부 경로 → [07-mcp-bash.md](07-mcp-bash.md#파일시스템-샌드박스-macoslinux) |

```json
{
  "version": 1,
  "providers": { "anthropic": { "apiKey": "sk-ant-api03-..." } },
  "defaultModel": "claude-sonnet-5",
  "channels": { "cli": { "enabled": true } },
  "historyLimit": 20
}
```

스키마에 없는 키도 보존됩니다(`additionalProperties: true`).
기본 모델은 `defaultModel`, 별칭은 `modelAliases`에 적습니다. 경로 경계와 bash 격리는 끌 수 없고, 밖 폴더는 승인으로 엽니다([10-folder-access.md](10-folder-access.md)).

### 모델 고르기

요청마다 쓰는 **기본 모델**은 `defaultModel`입니다 — `/model`로 고르거나 설치 위자드를 마치면 여기에 저장됩니다. `defaultModel`이 없거나 모델 목록에 없으면 모델 목록의 첫 모델(목록은 업체별로 묶이고, 업체 안에서 대체로 값싼 모델부터 정렬됩니다)을 씁니다. 다만 `defaultModel` 의 업체에서 모델 목록을 한 번도 받아 오지 못했으면(네트워크 끊김·시간 초과 등) 목록에 없어도 저장한 모델을 그대로 씁니다 — 그런 모델이 실제로 없으면 모델 호출이 실패합니다. `models.fallbacks`의 첫 모델은 기본 모델이 되지 않습니다(fallbacks는 실패했을 때 넘어갈 순서에만 쓰입니다).

`models.fallbacks[]`에는 `"provider:model"`·모델 ID·별칭 이름 문자열 또는 `{provider, model}` 객체를 적습니다. 형식이 틀리면 Gateway 로그에 `model-selection.invalid` 경고(틀린 칸 경로 포함)를 남기고 `models` 섹션 전체를 무시합니다.

모델 호출이 실패하면 다음 후보로 넘어갑니다. 후보는 이번에 쓰는 모델을 맨 앞에 두고(`/model`로 고른 모델은 쿨다운 중에도 맨 앞이고, 기본 모델은 쿨다운 중이면 뒤로 밀립니다), `models.fallbacks`를 적은 순서대로, 그다음 모델 목록의 나머지를 목록 순서대로 이어 **최대 3개**입니다. 시도 순서는 쿨다운에 따라 바뀔 수 있습니다(쿨다운 중인 모델은 뒤로 밀립니다 → [09-troubleshooting.md](09-troubleshooting.md)). `models.fallbacks` 중 모델 목록에 없는 모델(API 키가 없는 업체의 모델, 오타 등)은 후보에서 빠지고, Gateway가 시작할 때 로그에 `model-selection.fallback-unavailable` 경고(빠진 값 목록)를 한 번 남깁니다.

**별칭** — `opus`·`sonnet`·`haiku`는 내장 별칭이라 `models.fallbacks`에 이름만 적어도 됩니다. 이 셋은 마지막으로 받아 둔 실시간 모델 목록에서 그 계열의 최신 모델을 가리키고(받아 둔 목록이 없으면 sponge에 들어 있는 기본값), Gateway가 시작할 때 정해져 다시 시작할 때까지 바뀌지 않습니다. 특정 버전에 고정하거나 새 별칭을 만들려면 `modelAliases`에 적습니다:

```json
{
  "modelAliases": {
    "sonnet": "anthropic:claude-sonnet-5-6",
    "fast": "claude-haiku-5-5"
  },
  "models": { "fallbacks": ["fast"] }
}
```

같은 별칭이 여러 곳에 있으면 설정 파일의 `modelAliases` > 실시간 목록 > 내장 기본값 순으로 이깁니다.

### 로컬 모델 서버 (Ollama · LM Studio · vLLM)

내 컴퓨터(또는 같은 네트워크)에서 도는 모델 서버를 API 키 없이 쓸 수 있습니다. 서버를 먼저 켜 두고, 설정 파일에서 켭니다.

```json
{
  "providers": {
    "ollama": { "enabled": true }
  }
}
```

| 서버 | 공급자 id | 기본 주소 |
|------|-------------|-----------|
| Ollama | `ollama` | `http://127.0.0.1:11434/v1` |
| LM Studio | `lmstudio` | `http://127.0.0.1:1234/v1` |
| vLLM | `vllm` | `http://127.0.0.1:8000/v1` |

- **`baseUrl`** — 서버가 다른 주소·포트에 있으면 적습니다(`http://` 또는 `https://`로 시작해야 하며, 아니면 무시되고 시작할 때 경고가 남습니다). 예: `{ "enabled": true, "baseUrl": "http://192.168.0.20:11434/v1" }`
- **`contextWindow`** — 모델의 컨텍스트 창 크기(토큰, 정수). 대화 압축 시점을 정하는 값이며, 적지 않으면 **8192**로 봅니다. 서버에서 자동으로 알아내지는 않습니다.
- **모델 목록** — 서버의 `/v1/models`에서 받아 `/model`에 보여 줍니다. 서버가 꺼져 있어도 Gateway는 정상적으로 뜨고 목록만 비어 있습니다. 서버를 켜거나 모델을 새로 받았다면 `/model` 피커를 다시 열면 로컬 서버 목록이 새로 받아집니다(Gateway 재시작이 필요 없습니다). 원격 업체 목록도 피커를 열 때 새로 받습니다 — 받은 지 5분이 지나지 않았으면 그 목록을 그대로 보여 주고, 업체마다 5초 안에 목록을 다 받지 못하면 앞서 받은 목록을 유지합니다. 앞서 받은 목록이 없으면(첫 설치, `sponge setup`) sponge에 들어 있는 기본 목록을 보여 주므로 새로 나온 모델이 빠져 있을 수 있습니다. 피커를 열지 않아도 하루 한 번 백그라운드에서 갱신됩니다. 켜진 업체가 바뀌면 하루를 기다리지 않고 Gateway를 다시 시작할 때 바로 새로 받습니다. 목록에 없는 모델은 `"models": ["<모델 id>"]`로 더할 수 있습니다.
- **Ollama의 `num_ctx`** — Ollama는 요청마다 컨텍스트 길이를 정할 수 없어 모델 쪽 기본값(`num_ctx`)이 쓰입니다. 긴 대화를 쓰려면 Modelfile에 `PARAMETER num_ctx <토큰 수>`를 적어 모델을 만들고, 같은 값을 `contextWindow`에도 적어 두세요.
- API 키가 필요한 서버나 키를 거는 설정은 지원하지 않습니다. sponge는 환경의 `OPENAI_API_KEY`를 로컬 서버로 보내지 않습니다.
- `sponge setup`의 공급자 단계에서 "로컬 서버" 묶음으로도 고를 수 있지만, 위자드는 기본 주소만 씁니다 — 다른 주소는 설정 파일에서 고치세요.
