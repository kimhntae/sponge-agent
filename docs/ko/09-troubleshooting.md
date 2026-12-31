# 트러블슈팅

이 문서가 인용하는 화면 문구는 설정 언어가 `language: "ko"` 일 때의 것입니다. `"en"` 이면 같은 뜻의 영어 문구가 나옵니다.

---

## 시작 오류

### API 키 없음 (경고)

```
[warn] API 키가 없습니다. ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY, MINIMAX_API_KEY 또는 KIMI_API_KEY 중 하나 이상을 설정해 주세요.
```

이 경고는 터미널에 바로 나오지 않고 Gateway 의 시작 출력에 남습니다 — 세션 모드는 `~/.sponge/logs/gateway-boot.log`, 상시 모드는 `~/.sponge/logs/daemon.log` 입니다.

최소 하나의 API 키를 설정해야 에이전트가 응답합니다. [`sponge secret set provider.<공급자>`](01-installation.md#비밀-값-보관-sponge-secret)로 보관하거나(처음 넣은 뒤에는 `sponge gateway restart`), 환경 변수로 넘깁니다:

```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
# 영구 설정
echo 'export ANTHROPIC_API_KEY=sk-ant-api03-...' >> ~/.zshrc && source ~/.zshrc
```

---

### 설정 파일이 손상돼 Gateway 가 시작되지 않습니다

```
[sponge] ⚠ 설정 파일이 손상돼 Gateway 가 시작되지 않습니다 (~/.sponge/config/sponge.config.json: JSON 문법 오류 (3번째 줄 1번째 칸)) — 손상된 설정으로는 꺼 둔 provider·Telegram 을 알 수 없어서입니다. 파일을 고친 뒤 `sponge gateway start` 하세요.
```

`sponge.config.json`이 올바른 JSON이 아닙니다(쉼표·따옴표·괄호 누락 등). Gateway는 **시작하지 않고** 종료 코드 78로 끝납니다 —
손상된 파일로는 `enabled: false` 로 꺼 둔 공급자·Telegram 을 알 수 없어, 환경 변수에 키만 있어도 꺼 둔 것이 켜질 수 있기 때문입니다.

- `sponge gateway start`·`restart`·`status`·`sponge gateway install`·`sponge chat`·`sponge project new`, 그리고 실행 방식을 적용하며 Gateway를 띄우는 `sponge setup`이 이 줄을 보여주고, 같은 내용이 부트 로그(`[error] …`)와 `gateway.log`(`config.corrupt_refused`, 사유는 영어)에 남습니다. 상시 모드(OS 서비스)에서 macOS 는 1분에 한 번 시작을 다시 시도하므로 부트 로그(`daemon.log`)에 같은 줄이 계속 쌓일 수 있습니다. Linux(systemd)는 이 종료 코드로는 다시 띄우지 않습니다.
- JSON 문법 오류에는 처음 틀린 곳의 줄·칸이 붙습니다(파일이 중간에 끊겼으면 파일 끝). 파일 내용은 안내에 인용하지 않습니다(키가 섞이지 않게).
- 파일을 고친 뒤 `sponge gateway start` 하면 사라집니다. 고치기 어렵다면 파일을 지우고 `sponge setup`을 다시 실행하세요.
- 설정 파일이 깨진 채로 `sponge setup`을 실행하거나 API 키 환경변수 없이 `sponge chat`을 열면, 위자드를 시작하지 않고 파일 경로와 사유를 안내한 뒤 종료 코드 1로 끝납니다(위자드를 끝까지 채워도 저장이 거부되기 때문입니다).
- 이 상태에서 `/model` 같은 **저장**은 거부됩니다 — 깨진 파일 위에 덮어써 키가 사라지는 것을 막기 위해서이며, 원본은 `sponge.config.json.corrupt-<시각>`으로 복사됩니다.

**설정 파일을 읽을 수 없을 때(`EPERM`·`EACCES`)는 손상이 아닙니다.** sponge 대화의 셸 안처럼 데이터 폴더가 봉인돼 읽기가 거부되면 `설정 파일을 이 셸에서는 읽을 수 없어 …` 로 시작하는 안내가 나오고, 같은 명령들이 종료 코드 1로 끝납니다. 파일은 멀쩡할 수 있으니 고치거나 지우지 말고, 봉인되지 않은 터미널에서 다시 실행하세요. 이때 저장도 거부되지만 `.corrupt-<시각>` 복사본은 만들지 않습니다.

---

### "더 새 sponge 가 쓴 파일을 읽기 전용으로 둡니다"라는 알림이 뜸

Telegram 을 쓰면 Gateway 를 켤 때 소유자에게 한 번 오는 알림입니다. `sponge chat` 접속 안내, `sponge gateway status`, `sponge doctor` 에도 같은 문장이 나오고, 이 세 곳은 실행할 때마다 파일을 새로 확인합니다. 더 새 버전의 sponge 가 쓴 파일(예약 `cron.json`, 대화 목록 `conversations.json`·`sessions.json`, 프로젝트 목록·`project.json`, 모델 사용 상태 `profiles.json`, 설정 파일 등)을 이 버전이 다 알아보지 못할 때 — 보통 새 버전을 쓰다가 옛 버전으로 되돌린 경우 — 입니다.

**할 일**: 새 버전으로 다시 올리면 그대로 이어집니다(대화 기록은 이 버전에서 대화가 압축된 경우 예외 — 아래 절 참고). 파일을 손으로 지우거나 고치지 마세요 — 승인 기록을 지우면 새 버전에서 한 승인이 사라집니다.

옛 버전을 그대로 쓰는 동안에는 이렇게 됩니다.

- **파일은 보존됩니다.** 옮기거나 고쳐 쓰지 않습니다. 대신 그 파일에 저장해야 하는 변경(예약 추가·대화 목록 갱신 등)은 저장되지 않습니다.
- **안 보이는 내용이 생깁니다.** 맨 바깥에 모르는 칸만 더해진 파일은 아는 부분을 읽고(놓친 알림은 전하지 않고 새 버전을 기다립니다), 그 밖에는 파일 전체를 읽지 않습니다. 예약·대화 목록에서 일부 항목만 모르는 값이면 그 항목만 실행·표시하지 않고 파일에 그대로 두며, 나머지는 평소처럼 저장됩니다.
- **설정 파일**(`sponge.config.json`): Gateway 는 아는 칸으로 그대로 뜹니다. 설치 위자드는 열리지 않고(`sponge setup` 은 안내 한 줄과 함께 종료 코드 1), 기본 모델 저장·설정 변경은 "더 새 sponge 가 쓴 설정 파일이라 저장하지 않았습니다" 로 거부됩니다.
- **프로젝트 스킬 승인 기록**(`skill-approvals.json`): **그 프로젝트의 스킬이 전부 꺼집니다.** `/skills list` 가 그 이유를 알리고, `/skills approve`·`delete`·`restore` 는 "더 새 sponge 가 쓴 승인 기록"이라며 거절합니다.
- **줄 단위 기록**(대화 기록 `sessions/*.jsonl`, 시스템 잡 실행 이력, 브라우저 방문 기록): 새 버전이 쓴 줄만 건너뛰고 파일에 그대로 둡니다. 로그에 `…newer_lines` 이벤트(`count` 는 줄 수)가 남고, 대화 기록은 화면에도 알립니다 — [새 버전 sponge 에서 쓴 줄 안내](#새-버전-sponge-에서-쓴-줄-n개는-이-버전에서-보이지-않습니다가-뜸).

알림에는 다른 두 묶음이 함께 올 수 있습니다.

- **"더 새 sponge 가 썼거나 손으로 고친 파일"** — 모르는 칸만 있는 파일입니다. 직접 고친 적이 있으면 그 칸을 확인하세요.
- **"옛 판인데 옮기지 못한 파일"** — 포맷이 바뀐 sponge 는 Gateway 를 켤 때 옛 파일을 사본(`<파일>.v<옛판>.bak`)을 남기고 현재 판으로 옮깁니다. 옮기지 못한 파일은 원본 그대로 읽기 전용으로 두며, 까닭은 Gateway 로그에 있습니다. 까닭이 `EEXIST` 로 끝나면 내용이 다른 사본이 같은 이름으로 이미 있는 것이니, 그 사본의 이름을 바꾸고 Gateway 를 다시 켜세요 — 그때 옮깁니다. 줄 단위 기록에서 옮기지 못한 옛 판 줄은 건너뛰고 파일에 그대로 둔 채 로그에 `…older_lines` 이벤트로 남습니다.

---

### 포트 충돌

```
[sponge] Gateway를 시작할 수 없습니다: 3000 포트를 이미 다른 프로세스가 쓰고 있습니다 (EADDRINUSE)
```

Gateway 자신이 내는 이 줄은 부트 로그(`~/.sponge/logs/gateway-boot.log`)에 남습니다.

```bash
PORT=8080 sponge chat
```

점유 중인 것이 이전에 띄운 sponge Gateway라면 전용 명령으로 내립니다:

```bash
sponge gateway stop
```

그 밖의 프로세스가 점유 중이면 직접 확인:

```bash
lsof -i :3000
kill -9 <PID>
```

`sponge chat`·`sponge gateway start`가 포트 점유를 먼저 알려 주기도 합니다. 두 문구는 대처가 다릅니다.

- `다른 Gateway(pid N)가 응답하고 있습니다 — 이 데이터 디렉토리의 Gateway가 아닙니다`: 다른 `SPONGE_DATA_DIR`로 띄운 Gateway입니다. 안내된 대로 그 pid를 `kill`하거나 `PORT=<번호>`로 다른 포트를 쓰세요. 방금 `sponge gateway stop`을 쳤다면 종료를 확인하고 돌아오므로 이 문구가 나오지 않아야 합니다 — 나온다면 다시 한 번 시도하세요.
- `N 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다`: `lsof -i :N`으로 확인해 종료하거나 `PORT`를 바꾸세요. sponge는 그 프로그램을 건드리지 않고 Gateway도 띄우지 않습니다.

`Gateway를 시작할 수 없습니다:` 뒤에 다른 이유가 올 때도 있습니다(역시 부트 로그에 남습니다).

- `N 포트를 열 권한이 없습니다 (EACCES)`: 1024 미만 포트처럼 권한이 필요한 포트입니다 — `PORT` 를 높은 번호로 바꾸세요.
- `pid 파일을 쓰지 못했습니다 (…)`: `~/.sponge/run/` 폴더의 권한과 디스크 공간을 확인하세요.

---

### Gateway가 시작되지 않음 / 응답하지 않음

`sponge chat`·`sponge gateway start`가 `Gateway 시작에 실패했습니다`를 내면 함께 보이는 부트 로그 몇 줄이 원인입니다(설정 파일 오류, 키 없음 등). 전체는 `~/.sponge/logs/gateway-boot.log`(세션 모드, 기동마다 새로 씀)와 `~/.sponge/logs/gateway.log`에 있습니다. 상시 모드의 부트 실패는 `~/.sponge/logs/daemon.log`입니다.

```bash
cat ~/.sponge/logs/gateway-boot.log
grep '"event":"gateway.start_failed"' ~/.sponge/logs/gateway.log
```

`Gateway(pid N)가 떠 있지만 응답하지 않습니다`는 프로세스는 있는데 정해진 시간(보통 15초, 이번에 직접 띄운 Gateway는 최대 60초) 안에 답이 없다는 뜻입니다. 다른 터미널이 방금 띄워 부팅 중일 수 있어 sponge는 그 프로세스를 죽이지 않고 기다립니다. 계속 그렇다면 `sponge gateway restart`로 다시 시작하세요.

`Gateway가 N초 안에 시작하지 못했습니다. 이번 시작이 로그를 하나도 남기지 않았습니다 …`가 나오면 설정 문제가 아니라 기계가 바빠 시작이 늦어진 것입니다(함께 보이는 load average 줄 참고). 잠시 뒤 다시 실행하세요.

`버전이 다른 Gateway가 응답하고 있습니다 … 붙지 않습니다`는 Gateway와 CLI의 프로토콜이 맞지 않거나 [빌드가 다를 때](03-gateway.md) 나옵니다. 진행 중인 작업이 없고 다른 연결도 없으면 sponge가 알아서 지금 버전으로 한 번 다시 시작하므로 이 줄이 남지 않습니다. 이 줄이 보인다면 진행 중인 작업이나 다른 연결이 있거나 이 데이터 디렉토리의 Gateway인지 확인할 수 없는 경우입니다 — 안내된 이유를 확인한 뒤 `sponge gateway restart`로 맞추세요. 다시 시작해도 같다면 `sponge gateway install`로 서비스 정의를 갱신하세요.

---

### 빌드 파일 없음

```
Error: Cannot find module '.../dist/entrypoints/gateway/index.js'
```

`sponge`·`pnpm gateway`·`pnpm cli`는 소스를 직접 실행하므로 빌드가 필요 없습니다. 이 오류는 `node dist/…`를 직접 실행할 때만 나옵니다:

```bash
pnpm build
```

---

### Node.js 버전 오류

```
SyntaxError: Unexpected token ...
```

```bash
node --version          # v22.12.0 이상이어야 함
nvm install 22 && nvm use 22
```

---

## CLI 연결 오류

### Gateway에 연결할 수 없음

```
[sponge] gateway에 연결할 수 없습니다: ws://localhost:3000
'sponge chat'으로 실행하면 gateway가 자동으로 시작됩니다.
(개발 중 따로 띄우려면 별도 터미널에서 'pnpm gateway')
오류: <원인>
```

마지막 `오류:` 줄이 실제 원인입니다(`ECONNREFUSED` 등). `sponge chat`을 사용하면 Gateway가 자동으로 기동됩니다. 개발 중 단독 실행이 필요하다면:

```bash
pnpm gateway    # 또는: node dist/entrypoints/gateway/index.js
```

### Gateway에 연결했지만 대화를 열지 못함

```
[sponge] Gateway 에 연결했지만 대화를 열지 못했습니다: <원인>
```

Gateway 는 떠 있고 연결도 됐지만, Gateway 가 대화 시작을 거절한 경우입니다(예: 프로젝트 목록 파일을 읽지 못함). 연결 문제가 아니므로 Gateway 를 다시 띄울 필요는 없습니다 — `:` 뒤의 원인을 먼저 해결하세요.

---

## 대화 오류

### "새 버전 sponge 에서 쓴 줄 N개는 이 버전에서 보이지 않습니다"가 뜸

대화를 열 때(CLI 의 `/resume`·새 창·프로젝트 전환) 다시 그린 대화 끝에 "새 버전 sponge 에서 쓴 줄 N개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다." 한 줄이 나옵니다. 끝에 "이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다."가 이어집니다.

- **무엇**: 그 대화의 기록(`sessions/*.jsonl`)에 이 버전이 읽지 못하는 줄이 N개 있습니다. 그 줄은 화면에도 모델 기록에도 들어가지 않습니다. 이 버전에서 대화가 압축되면(`/compact` 와 자동 압축 모두) 요약은 그 줄 없이 만들어지고, 새 버전은 압축 뒤부터 읽으므로 올린 뒤에도 그 줄이 화면·모델 기록에 돌아오지 않습니다 — 줄은 파일에 그대로 남습니다.
- **왜**: 새 버전 sponge 에서 쓴 줄입니다 — 보통 새 버전을 쓰다가 옛 버전으로 되돌린 경우입니다.
- **대처**: sponge 를 새 버전으로 다시 올리세요. 그 대화의 줄이 필요하면 이 버전에서 압축하기 전에 새 버전으로 올리세요. 줄은 파일에 그대로 있으니 파일을 지우거나 고치지 않습니다.

### 응답이 이상하거나 대화가 꼬임

이전 대화 내용이 오염된 경우:

```bash
# 1. sessionId 확인
cat ~/.sponge/state/projects/<프로젝트>/sessions.json

# 2. transcript 삭제
rm ~/.sponge/state/projects/<프로젝트>/sessions/<sessionId>.jsonl
```

가장 간단한 방법은 `/clear`입니다 — 서버 세션을 새로 시작하므로 에이전트가 오염된 이력을
더는 보지 않습니다. 다만 **이전 transcript 파일은 보관되므로**, 파일 자체를 없애야 한다면
위처럼 지우고 Gateway를 재시작하세요.

```
❯ /clear                # 새 세션으로 시작 — 오염된 이력을 더는 읽지 않음 (기록은 파일로 보관)
❯ /compact              # 요약 압축 — 같은 세션 유지 (80% 도달·답이 잘린 때 자동 실행)
❯ /project use <other>  # 다른 프로젝트로 전환 (이력이 독립)
```

전체 초기화 — 먼저 `sponge gateway stop`으로 Gateway를 내리세요. 이 명령은 대화 기록뿐 아니라 설정(API 키·봇 토큰), 모든 프로젝트 폴더, 공용 구역(`shared/` — 사용자 스킬 포함), 승인 기록까지 지웁니다(`SPONGE_DATA_DIR`을 바꿨다면 그 폴더가 대상). `sponge secret` 으로 키체인에 보관한 값은 남으니, 함께 지우려면 먼저 `sponge secret rm` 을 쓰세요:

```bash
rm -rf ~/.sponge/
```

---

### 응답이 중간에 끊김 / 에러 응답

모델 API 오류인 경우 다음 후보 모델로 폴백이 자동으로 발생합니다. 넘어갈 때 `<모델> 실패(<이유>) → 다음 후보로`가, 후보가 모두 실패하면 `N개 후보 전부 실패 — 마지막: …`이 표시됩니다. 네트워크가 끊겨 끝났으면 모델 이름 대신 `네트워크에 연결하지 못했습니다 — …`가 표시됩니다. 인증 실패로 끝났으면 업체 이름과 할 일이 표시됩니다 — API 키를 쓰는 업체는 화면에 나온 명령으로 키를 다시 넣고(보관한 키면 `sponge secret set provider.<공급자>`, 그 밖에는 `sponge setup`), Claude Code는 터미널에서 `claude`를 실행해 다시 로그인하세요. 업체가 보낸 오류 원문은 Gateway 로그에 남습니다. 답에서 API 키나 토큰처럼 생긴 글을 발견하면 답을 멈추고 `답에 키 모양의 글(<패턴 이름>)이 있어 여기서 멈췄습니다`를 표시합니다 — 다른 모델로 넘어가지 않고, 그 글은 표시하지 않습니다.
파이프 등 터미널이 아닌 곳의 `sponge chat`은 이미 출력한 글을 지울 수 없어, 앞 후보가 글을 쓰다 넘어가면 줄바꿈과 `다음 모델로 다시 답합니다` 한 줄 뒤에 다음 후보의 답을 이어서 냅니다.
쓰려던 모델(`/model`로 고른 모델 또는 기본 모델)이 아닌 모델이 답하면, 그 답 뒤에 `<원래 모델> 대신 <답한 모델> 모델이 답하고 있습니다 — <원래 모델> 실패(<이유>)`가 대화마다 한 번 나옵니다(이유를 모르면 뒷부분 없이). 이유가 `auth`이면 다음 줄에 다시 로그인하거나 키를 다시 넣으라는 할 일이 붙습니다. 원래 모델이 다시 답하면 `<원래 모델> 모델이 다시 답합니다`가 한 번 나옵니다. 알린 뒤에는, 실패한 시도가 화면에 아무것도 내지 않았으면 `실패(<이유>) → 다음 후보로` 줄을 다시 내지 않습니다. 어느 모델까지 알렸는지는 Gateway 메모리에만 있어, 다시 시작하면 대체 중인 대화에 한 번 더 알리고 그사이 원래 모델로 돌아온 것은 알리지 않습니다.
후보는 이번에 쓰는 모델(`/model`로 고른 모델 또는 기본 모델)을 맨 앞에 두고 모델 목록의 나머지를 이어 최대 3개입니다. 기본 모델이 정해지는 순서와 `models` 설정 → [01-installation.md](01-installation.md#모델-고르기)

오류 종류별 동작 (`classifyError`가 자동 분류):

| FailoverReason | 해당 오류 | 동작 |
|----------------|-----------|------|
| `billing` | 402, 잔액 부족 | 다음 후보로 폴백 — 남은 후보가 모두 같은 공급자면 바로 실패 |
| `rate_limit` | 429, rate limit·overloaded | 다음 후보로 폴백 |
| `auth` | 401·403, 인증 오류 | 다음 후보로 폴백 — 남은 후보가 모두 같은 공급자면 바로 실패 |
| `timeout` | 408, 타임아웃(모델 서버가 제때 답하지 않음 포함), `ETIMEDOUT`·`ECONNRESET` 등 | 다음 후보로 폴백 |
| `unavailable` | 500·502·503·Cloudflare 오류 | 다음 후보로 폴백 |
| `network` | 응답을 받지 못한 연결 실패 — 네트워크 끊김, 서버에 닿지 않음 | 다음 후보로 폴백 — 남은 후보가 모두 같은 공급자면 바로 실패 |
| `context_overflow` | 컨텍스트 초과 | 컴팩션 후 재시도 — 후보가 여러 개면 폴백하지 않고 바로 실패 |
| `format` | 400, 응답 파싱 오류 | 다음 후보로 폴백 — 남은 후보가 모두 같은 공급자면 바로 실패 |
| `not_found` | 404 — 그 이름의 모델이나 주소가 없음 | 다음 후보로 폴백 |
| `credential_in_answer` | 모델의 답에 API 키·토큰 모양의 글이 있음 | 폴백하지 않고 바로 실패 |
| `unknown` | 기타 | 다음 후보로 폴백 |

`credential_in_answer`로 실행이 멈춰도 그 전에 도착한 글은 되돌리지 않습니다. 키가 여러 조각으로 나뉘어 오면 앞부분이 이미 화면에 보였을 수 있습니다.

오류 없이 빈 답이나 끊긴 답(스트림이 끝나지 않은 답)이 와도, 그 시도에서 도구를 쓰지 않았다면 다음 후보로 넘어갑니다. 이 경우에는 쿨다운이 붙지 않습니다. 도구를 이미 썼으면 같은 부작용이 반복될 수 있어 넘어가지 않고 그 답으로 끝납니다.

실패한 모델에는 쿨다운이 붙습니다 — `billing`은 5시간 고정, 그 밖의 이유는 연속 실패 횟수에 따라 1분 → 5분 → 25분 → 60분(상한). `network`와 `credential_in_answer`에는 쿨다운이 붙지 않습니다(모델 탓이 아니므로). 쿨다운은 모델을 끄는 것이 아니라 다음 실행에서 후보 순서를 뒤로 미루는 것이며, `/model`로 직접 고른 모델은 쿨다운 중에도 먼저 시도합니다. CLI 에서는 그 `sponge chat` 창에서 고른 경우만 해당합니다 — 새로 띄운 창에서는 저장된 모델도 기본 모델이라 쿨다운 중이면 뒤로 밀립니다.

로그에서 상세 원인 확인:

```bash
grep '"level":"error"' ~/.sponge/logs/gateway.log
```

### 툴 결과가 `[BLOCKED: injection signature(s) …]`로 표시됨

읽어온 콘텐츠(웹 페이지·파일·명령 출력)에서 프롬프트 인젝션 시그니처가 감지돼 보안
스캔이 원문 주입을 차단한 것입니다. `[UNTRUSTED CONTENT …]` 래퍼는 저위험 감지 —
콘텐츠는 전달되되 경고 표시만 붙습니다. 관리 파일(memory.md 등) 쓰기가
`[DENIED by tool policy: …]`로 거부되는 경우도 같은 방어입니다.

정상 콘텐츠가 반복 차단되는 경우(예: 보안 문서 분석 작업) 전역으로 끌 수 있습니다:

```json
// sponge.config.json
{ "security": { "injectionScan": { "enabled": false } } }
```

기본값은 활성(fail-secure)이며, 끄면 memory/skills 오염 방어도 함께 꺼집니다 (비권장).
로그 이벤트: `security.injection.{blocked,wrapped,write_denied,restored,channel_blocked,channel_wrapped,skill_excluded}`

#### 대화 시작에 "되돌리기" 창이 뜸

외부에서 읽어온 콘텐츠에 저위험 의심 문구가 있었고, 에이전트가 그 문구를 관리 파일(PROJECT·STRUCTURE·todo·memory)에 옮겨 적었다면, 다음 소유자 1:1 대화를 시작할 때 출처 도구와 더해진 줄을 보여 주는 창이 먼저 뜹니다. **되돌리기**를 고르면 쓰기 직전 내용으로 복원되고(그 뒤 변경도 함께 사라집니다), **그대로 두기**를 고르면 유지됩니다. 답하지 않고 시간이 지나면 아무것도 바뀌지 않고, 다음 소유자 대화에서 같은 창을 다시 묻습니다. 후보가 여럿이어도 창 하나가 답 없이 끝나면 남은 후보는 그 대화에서 묻지 않고 모두 다음 대화로 미룹니다(대화 시작이 늦어지는 건 최대 한 번의 대기 시간). 로그 이벤트: `security.provenance.{candidate,restored,dismissed,deferred}` (실패 시 `candidate_failed`·`invalid_candidate`·`review_failed`)

---

### bash 명령이 `Operation not permitted`로 실패함

파일시스템 샌드박스(macOS `sandbox-exec`·Linux bubblewrap 커널 격리)가 프로젝트 디렉토리 밖 경로에 대한
읽기/쓰기를 차단한 것입니다 — 명령이 리터럴 경로든 변수 간접 참조든 다른 인터프리터를
경유하든 동일하게 막힙니다. 의도된 동작입니다(상세: [07-mcp-bash.md](07-mcp-bash.md#파일시스템-샌드박스-macoslinux)).

정말 필요한 경로라면 승인 창에서 **이 세션** 또는 **영구**로 허용하세요 — [10-folder-access.md](10-folder-access.md).
승인 창 없이 거부됐다면 승인으로 열 수 없는 경우입니다. 에이전트가 아래 중 어느 것인지 답에서 알려 줍니다:

- 봉인 구역 — sponge 내부 상태·설정·로그·다른 프로젝트의 폴더, 자격증명(`~/.ssh` 등)
- sponge 자신이 실행 중인 프로세스를 가리키는 경로(그 환경 변수·메모리·열린 파일)
- 승인 창을 띄울 곳이 없는 실행 — 예약 실행(cron) 등
- 공용 구역에서 자기 프로젝트의 공유 폴더가 아닌 곳에 쓰기(다른 프로젝트의 공유 폴더·`shared/` 바로 아래)
- 사용자 스킬을 직접 고치기 — 스킬 초안을 승인할 때만 바뀝니다
- 개인 기억(`memory.md`·`todo.md`·일일 로그)과 사용자 프로필 — 소유자가 지금 직접 하는 대화에서만 읽고 고칩니다(예약 실행도 안 됨)
- 이후 대화가 지시로 따르는 파일(`PROJECT.md`·`STRUCTURE.md`·프로젝트 스킬) — 그 파일을 고칠 수 없는 대화에서
- 그 프로젝트의 영구 승인 기록(`project.json`)을 읽지 못하는 상태 — 파일이 없거나 손상됐을 때, 또는 더 새 sponge 가 쓴 파일이라 이 버전이 읽지 못할 때(`version` 이 이 버전이 아는 것보다 더 높거나, 항목 안에 모르는 칸이 있음). 맨 바깥에 모르는 칸만 더해진 파일은 읽습니다. 스킬 승인 기록(`skill-approvals.json`)은 이 차단에 쓰이지 않습니다
- (Linux) 셸 명령으로 아직 없는 밖 경로에 새로 쓰기 — 파일 도구로 만들거나 먼저 만들어 두세요
- (Linux) 셸 명령으로 `/proc` 아래 쓰기

bash 도구 자체가 노출되지 않는 경우는 macOS/Linux가 아니거나 격리 도구를 쓸 수 없는 것입니다 —
로그 이벤트 `sandbox.unavailable`(reason 포함) 확인. macOS는 `/usr/bin/sandbox-exec`를 찾지 못한 경우입니다.
Linux는 reason에 따라: `bubblewrap`·`slirp4netns` 미설치(`sudo apt install bubblewrap slirp4netns`) ·
Ubuntu 23.10+의 AppArmor가 user namespace를 막음(`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`) ·
`/dev/net/tun`을 열 수 없음(컨테이너라면 `--device /dev/net/tun`). `/bypass` 세션에서는 Linux bash가 이유와 함께 거부됩니다.
Linux 셸에서 `127.0.0.1`의 프록시에 연결이 안 되는 것도 의도된 동작입니다(상세: [07-mcp-bash.md](07-mcp-bash.md#linux에서-필요한-것)). 커널 격리 없이 bash를 쓰는 설정은
없습니다(`sandbox` 섹션에 `enabled` 같은 모르는 키를 적으면 `sandbox.config.invalid`
경고가 남습니다).

---

### 파일 도구가 macOS 15.2 이상이 필요하다고 함

macOS 15.1 이하에서는 에이전트의 파일 도구(읽기·쓰기·고치기·지우기·옮기기·찾기, 받은 파일 꺼내기, 스킬 초안 쓰기)가 승인 창을 띄우지 않고 이 이유로 끝납니다.
확인한 파일과 실제로 여는 파일이 같다고 보장하는 macOS 기능이 15.2 부터 있기 때문입니다. 보장할 수 없으면 봉인 구역이 열릴 수 있어 아무것도 열지 않습니다.

- **해결**: macOS 를 15.2 이상으로 올리세요. sponge 설정은 바꿀 것이 없습니다.
- **그 사이**: bash 도구는 그대로 동작하니, 셸 명령으로 파일을 읽고 고쳐 달라고 하면 됩니다. bash 도구가 없는 대화에서는 파일을 다룰 수 없습니다.
- 로그 이벤트: `tool.link_free.unavailable`

---

### 셸 안에서 `gh`·git 인증이 안 됨 (macOS 키체인)

에이전트의 bash에서 `gh auth status`가 로그인되지 않았다고 하거나, git push·비공개 저장소 clone이 비밀번호를 묻거나
인증 실패로 끝납니다. 같은 명령이 sponge 밖 터미널에서는 됩니다.

macOS의 `gh`와 git `credential-osxkeychain`은 인증 정보를 키체인에 둡니다. 키체인은 자격 증명 저장소라
모든 세션의 셸이 키체인 서비스에 연결하지 못합니다 — 소유자 대화에서도, `/bypass` 세션에서도, 승인으로도 열리지 않는 의도된 동작입니다
(상세: [07-mcp-bash.md](07-mcp-bash.md#파일시스템-샌드박스-macoslinux)). https 연결 자체는 막히지 않으므로 공개 저장소 clone·패키지 설치는 됩니다.

인증이 필요한 작업(push·비공개 저장소·`gh` 명령)은 sponge 밖 터미널에서 하세요.

---

### 파일이 깨졌다·쓰기가 실패했다·내부 오류 알림이 옴

Gateway 가 시작할 때나 실행 중에 소유자에게 이런 알림을 보낼 수 있습니다. `sponge gateway status`·`sponge doctor` 에도 같은 내용이 나옵니다.

- `⚠️ [프로젝트] 대화 목록 파일이 깨져 비어 있는 것으로 다시 시작했습니다 … 원본은 <경로> 에 보관했습니다` (되돌리기 후보·구조 리뷰 기록도 같은 모양): 깨진 원본은 `*.corrupt-<시각>` 이름으로 옆에 보관됩니다. 기록을 살리려면 그 파일을 확인해 되돌리세요. `읽을 수 없어` 로 끝나는 알림은 파일 권한이나 상태 문제라 그 자리에 그대로 두며, 고칠 때까지 시작할 때마다 알립니다.
- `⚠️ <저장소> 쓰기가 실패해 바뀐 내용이 디스크에 남지 않고 있습니다 …`: 디스크 공간과 권한을 확인하세요. 실패 횟수는 `sponge gateway status` 에, 어느 파일인지는 `gateway.log` 에 있습니다.
- `⚠️ 내부 오류(unhandledRejection)…` · `🚨 내부 오류(uncaughtException)…`: Gateway 는 계속 돌고 있습니다. 같은 종류는 한 시간에 한 번만 알리며, 자세한 내용은 `gateway.log` 에 있습니다.
- 예약 파일·감시 예약 진행 기록이 깨졌다는 알림은 [11-cron.md](11-cron.md#예약-파일이-깨졌을-때) 참조.

---

## Gateway 오류

CLI·Telegram 봇을 정상적으로 쓰는 중에는 아래 오류를 볼 일이 없습니다 — 직접 만든 클라이언트나
자동화 스크립트가 프로토콜을 잘못 따를 때 나오는 오류입니다. raw 에러 프레임과 전체 프로토콜
스펙은 [gateway-rpc.md](gateway-rpc.md#자주-보는-에러-프레임) 참조.

- **"invalid handshake"**: 연결 후 첫 요청이 `connect`가 아니었습니다.
- **"unknown method"**: 서버가 모르는 메서드를 호출했습니다 — sponge 버전이 다를 수 있습니다.

---

### `send` — channel not available

```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "channel \"telegram\" not available" } }
```

보관한 값(`sponge secret list`)에도 설정 파일(`channels.telegram`)에도 `TELEGRAM_BOT_TOKEN` 환경 변수에도 봇 토큰이 없거나, 보관한 토큰을 읽지 못하거나, 설정에서 Telegram을 껐는데(`enabled: false`) `channel: "telegram"`을 사용한 경우. `sponge setup`으로 켜고 토큰을 넣거나 환경 변수를 설정한 뒤 Gateway를 재시작하세요.

---

## Telegram 오류

### 봇이 응답하지 않음

1. 봇 토큰 확인 — `sponge secret list` 의 `telegram.bot-token`, 설정 파일 `channels.telegram`(`botToken`, `enabled` 는 생략 가능), `TELEGRAM_BOT_TOKEN`. 설정에 `enabled: false`가 있으면 보관한 값이나 환경변수가 있어도 꺼진 상태
2. `~/.sponge/logs/gateway.log`에 `telegram.started` 이벤트 있는지 확인
3. BotFather에서 봇이 활성화 상태인지 확인 (`/mybots`)
4. 소유자 DM인데도 응답이 없다면 `ownerId`가 등록돼 있는지 확인 — 없으면 소유자 DM도 차단되고 로그에 `telegram.admission.owner_unset` 경고가 남습니다(`sponge setup`으로 등록).

봇은 **소유자와의 1:1 대화에만** 응답합니다. 그 밖의 채팅에서 응답이 없는 것은 고장이 아니라 입장 관문입니다 → [05-telegram.md](05-telegram.md#응답하는-채팅--소유자-11-dm뿐).

### 맥이 잠자는 동안 답이 최대 17분 늦게 옴

**증상**: Gateway를 띄운 맥이 잠자기에 들어가면 Telegram 메시지에 대한 답이 몇 분에서 최대 17분쯤 늦게 옵니다. 맥이 깨어 있을 때는 바로 답합니다.

**원인**: 잠자기 중에는 macOS가 15~17분마다 잠깐 깨어날 때(`DarkWake`)만 네트워크가 돕니다. Gateway는 그 짧은 깨어남 동안에만 메시지를 받습니다. `pmset -g log | grep DarkWake`로 깨어난 시각을 볼 수 있습니다.

**대처** — 둘 다 **전원이 연결돼 있을 때만** 효과가 있고, 노트북 덮개를 닫으면 이 설정과 상관없이 잠듭니다.

- 전원 연결 중에는 잠들지 않게 하기:
  ```bash
  pmset -g | grep ' sleep'     # 지금 값(분)을 적어 둡니다
  sudo pmset -c sleep 0        # 전원 연결 시 잠자기 끔
  sudo pmset -c sleep <원래 값>  # 되돌리기
  ```
- Gateway가 떠 있는 동안만 잠들지 않게 하기(시스템 설정은 그대로):
  ```bash
  sponge gateway status        # "실행 중 (pid N)"의 N
  caffeinate -s -w <PID>       # 그 Gateway가 끝나면 함께 끝납니다
  ```
  Gateway를 다시 시작하면 pid가 바뀌므로 `caffeinate`도 다시 실행합니다.

---

## 브라우저 도구 오류

### "이 기계에서는 브라우저를 쓸 수 없다"고 답함

도구가 사유를 함께 말합니다 — Google Chrome(또는 Chromium)이 설치되어 있지 않음 · 창을 띄울 화면이 없음(Linux 에서 `DISPLAY`·`WAYLAND_DISPLAY` 없음) · 지원하지 않는 운영체제. `sponge doctor` 마지막 줄에서도 같은 사유를 볼 수 있습니다. Chrome 을 설치하거나 화면이 있는 세션에서 다시 띄우세요. 그동안 에이전트는 `web_fetch` 로 가거나 페이지를 직접 봐 달라고 요청합니다.

### "다른 프로젝트의 브라우저가 자리를 다 쓰고 있다"고 답함

프로젝트 Chrome 은 모든 프로젝트를 합쳐 동시에 4개까지입니다. 자리는 어느 Chrome 이 마지막 사용 10분 뒤 닫혀야 납니다 — 잠시 뒤 다시 시켜 보세요. 에이전트는 사용자가 말하기 전에는 다시 시도하지 않습니다.

### 조종 포트를 다른 프로그램이 쓰고 있다고 함

브라우저가 시작하지 못했다는 답입니다. 그 포트를 쥔 다른 프로그램을 닫고 다시 시켜 보세요. 에이전트는 스스로 다시 시도하지 않습니다.

### 브라우저를 처음 열 때 오래 걸리거나 시작하지 못했다고 함

macOS 가 Chrome 의 서명을 처음부터 다시 확인하는 때가 있어, 평소 1~2초인 시작이 15초쯤 걸리기도 합니다. sponge 는 Chrome 이 살아 있는 동안 최대 1분까지 기다립니다. Chrome 이 켜지다 꺼지면 기다리지 않고 바로 알립니다. 1분이 지나도 시작하지 못했다고 하면 한 번 더 시켜 보세요. 걸린 시간은 `~/.sponge/logs/gateway.log` 의 `browser.started`·`browser.launch_failed` 줄에 `startMs`(밀리초)로 남습니다.

### "로봇 확인(CAPTCHA)"이 떠서 멈춤

에이전트는 풀지도 피하지도 않습니다. sponge 가 도는 컴퓨터의 Chrome 창에서 직접 푼 뒤 에이전트에게 계속하라고 하세요.

### 이동이 "승인되지 않은 사이트라 막혔다"고 함

페이지가 승인하지 않은 다른 사이트로 가려 해서 멈춘 것입니다. 그 사이트가 필요하면 에이전트가 그 주소를 직접 열게 하세요 — 그때 승인 창이 뜹니다. 링크가 새 탭으로 열리려 할 때도 새 탭은 열리지 않습니다.

> 브라우저 도구를 끄는 법, 로그인한 창이 디스크에 남기는 것 → [07-mcp-bash.md](07-mcp-bash.md#브라우저-도구-browser_open-외-7개)

## 스킬 오류

### 스킬이 `/help`에 나타나지 않음

`/help`의 스킬 목록은 `sponge chat`을 열 때(또는 `/skills`로 스킬을 바꾼 뒤) Gateway에서 받은 활성 스킬 목록입니다 — 자동완성과 같습니다. 방금 만든 스킬이면 `sponge chat`을 다시 열어 보세요. 승인 전 초안은 나오지 않고(`/skills list`에서 확인), `help`·`clear` 같은 내장 명령과 이름이 같은 스킬도 빠집니다(`/이름`이 내장 명령으로 실행되기 때문).

활성화 조건 확인:

```bash
# requires.bins 에 "gh" 가 있는 경우
which gh    # 없으면 gh CLI 설치 필요

# requires.env 에 "NOTION_API_KEY" 가 있는 경우
echo $NOTION_API_KEY   # 비어있으면 환경 변수 설정 필요
```

이 확인은 내 셸 기준입니다. 상시 모드(OS 서비스)로 띄운 Gateway 는 셸 환경변수를 받지 않으므로(서비스 정의에는 `SPONGE_DATA_DIR`·`PORT`·`PATH` 만 들어갑니다), 셸에서 값이 보여도 `requires.env` 스킬은 꺼져 있을 수 있습니다. `requires.bins` 는 서비스를 등록할 때의 `PATH` 로 찾으니, 프로그램을 새로 설치했으면 `sponge gateway install` 을 다시 실행하세요.

SKILL.md frontmatter 형식 오류 여부 확인:
- `---` 구분선이 첫 줄이어야 함
- `name`과 `description` 필드가 반드시 있어야 함

로그(`~/.sponge/logs/gateway.log`)에서 `skills.parse.skipped`(frontmatter 없음·필수 필드 없음), `skills.metadata.malformed`(`metadata` 줄이 올바른 JSON이 아님), `security.injection.skill_excluded`(인젝션 시그니처로 제외)를 확인하세요. 이름이 `.`으로 시작하는 폴더는 스킬로 읽지 않습니다.

---

## 로그 분석

Sponge는 모든 이벤트를 JSON 구조화 로그로 `~/.sponge/logs/gateway.log`에 기록합니다
(`pnpm gateway`·`sponge chat` 어느 쪽으로 띄웠든 동일 — `sponge chat`이 백그라운드로 띄우는
gateway도 이 파일에 기록됩니다). 파일이 10MB를 넘으면 `gateway.log.1`·`.2`로 자동 rotation되며
최대 3개(약 30MB)까지만 보관됩니다. 기본적으로 `debug` 레벨은 기록되지 않습니다.
오류 글 등에 API 키·토큰 모양의 값이 들어 있으면 `[REDACTED:openai_api_key]`처럼 가려서 적습니다. 모양이 알려지지 않은 비밀은 가려지지 않으니, 로그를 남에게 보내기 전에 한 번 훑어보세요.

`sponge chat` 창 쪽 로그(연결 오류·거부된 요청 등)는 같은 폴더의 `~/.sponge/logs/cli.log`에 남습니다 — 창이 여럿이면 한 파일에 덧붙고, 창이 쓴 줄마다 어느 창인지 `windowKey`가 붙습니다.
`sponge chat`·`sponge gateway status` 같은 `sponge` 명령이 자기 [빌드 식별](03-gateway.md)을 읽지 못해 남기는 `build.identity_unreadable` 경고도 이 파일에 들어갑니다 — 이 줄에는 `windowKey`가 없고, 명령 화면에는 나오지 않습니다.
창이 이 파일에 처음 쓰지 못하면 그 창 화면에 경고가 한 번 뜹니다 — 디스크 공간과 폴더 권한을 확인하세요.

```bash
# 실시간으로 보기
tail -f ~/.sponge/logs/gateway.log

# 에러만 보기
grep '"level":"error"' ~/.sponge/logs/gateway.log

# 특정 이벤트 보기
grep '"event":"gateway\.' ~/.sponge/logs/gateway.log

# 예쁘게 보기 (jq 필요)
tail -f ~/.sponge/logs/gateway.log | jq '.'
```
