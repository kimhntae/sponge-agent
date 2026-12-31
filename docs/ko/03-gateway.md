# Gateway 모드 (WebSocket 서버)

외부 클라이언트(CLI REPL, Telegram 봇, 자동화 스크립트 등)가 WebSocket으로 에이전트에 접속하는 서버입니다.

## 실행

일반 사용 시 `sponge chat`이 Gateway를 자동으로 기동합니다.

개발 중 Gateway만 단독으로 띄우려면:

```bash
# 개발 모드
pnpm gateway

# 프로덕션 (pnpm build 후)
node dist/entrypoints/gateway/index.js
```

기본 포트 `3000`. 변경:

```bash
PORT=8080 sponge chat
# 또는 개발 중 단독 실행 시
PORT=8080 pnpm gateway
```

`sponge chat`은 설정과 상관없이 항상 같은 기기의 `ws://localhost:<PORT>`로 붙습니다. `PORT`를 바꿨다면 `sponge chat`을 실행하는 셸에도 같은 값을 주세요.

### 실행 방식 — 세션 모드와 상시 모드

Gateway를 어떻게 띄우느냐는 두 가지이며, 설정 키는 없습니다. **이 데이터 폴더·포트용 OS 서비스가 등록돼 있으면 상시 모드, 아니면 세션 모드**입니다. 서비스는 계정당 하나라, 다른 데이터 폴더(`SPONGE_DATA_DIR`)나 포트(`PORT`)용으로 등록된 서비스는 무시하고 세션 모드로 띄웁니다. 다른 데이터 폴더용 서비스가 등록돼 있으면 `sponge gateway status`가 그 폴더·정의 파일과 `sponge gateway install --force` 안내를 한 줄로 보여 줍니다.

| | 세션 모드 (기본) | 상시 모드 |
|---|---|---|
| 등록 | 필요 없음 | `sponge gateway install` |
| 띄우는 쪽 | `sponge chat`·`sponge gateway start`가 독립 프로세스로 띄움 | OS 서비스(로그인 시 자동 시작) |
| 꺼지는 때 | CLI가 없고 할 일도 없을 때 스스로 종료 — 사용자 예약·Telegram 채널·실행 중인 작업·진행 중인 시스템 작업이 있으면 남음 | 사용자가 끌 때만 (`sponge gateway stop`·`uninstall`) |

`sponge chat`으로 띄운 Gateway는 **detached 독립 프로세스**라 CLI를 닫아도 살아 있습니다(여러 `sponge chat` 인스턴스가 하나를 공유하기 위한 설계).

세션 모드 Gateway가 CLI 연결이 없어도 남는 사유는 다섯 가지입니다: 상시 모드 · Telegram 채널 · 사용자 예약 N건 · 실행 중인 작업 N건 · 시스템 작업 진행 중 N건(증류·구조 점검처럼 sponge 가 스스로 하는 작업). 주간 증류·구조 점검은 등록돼 있다는 것만으로는 사유가 아닙니다. 사유가 없어지는 순간(작업 종료·예약 삭제·완료·시스템 작업 종료)에 연결된 CLI도 없으면 그때 꺼집니다. CLI가 한 번도 붙지 않은 Gateway(`sponge gateway start`로 띄우고 CLI를 붙이지 않았거나, 띄운 CLI가 붙기 전에 죽은 경우)도 기동 뒤 60초가 지나면 같은 판정을 한 번 받습니다. 상태 조회(`status`)만 붙은 것은 붙은 것으로 치지 않습니다. 남을 사유가 있으면 그대로 남고, 없으면 그때 꺼집니다.

색을 256개 이상 쓰고 폭이 72칸 이상인 터미널에서는 `sponge gateway status`가 sponge 캐릭터를 그리고 그 옆에 이름·실행 상태·상주 사유·끄는(켜는) 방법을 둡니다(폭을 넘는 줄은 캐릭터 아래에 둡니다) — 실행 중이면 평소 얼굴, 꺼져 있으면 세션 모드는 자는 얼굴·상시 모드는 꺼진 얼굴입니다. 떠 있는지 분명하지 않을 때(응답이 없거나, 다른 빌드이거나, 남이 포트를 쓸 때)와 그 밖의 터미널(파이프·`NO_COLOR` 포함)에서는 글만 나옵니다.

항상 띄워 두려면 `sponge gateway install`로 상시 모드로 전환하세요.
세션 모드에서 첫 예약을 만들면 "이 예약은 Gateway가 떠 있는 동안만 실행됩니다. 컴퓨터를 재시작하면 sponge chat을 다시 열 때까지 멈춥니다 — 항상 실행하려면 sponge gateway install." 안내가 나옵니다.

Gateway는 1분마다 시스템 작업 — 매일 00:05 일일 요약, 월요일 04:00 주간 유지보수(증류·구조 점검), 매일 04:30 상태 폴더 정리 — 을 놓쳤는지 확인하고, 놓쳤으면 한 번만 돌립니다 — 기동 직후와 잠자기에서 깨어난 뒤가 같은 길입니다. 사용자 예약을 끄는 `cron.enabled: false`([예약 실행](11-cron.md#설정-키))와 상관없이 돌고, 모델을 쓰는 작업은 그 프로젝트에서 대화가 진행 중이면 끝날 때까지 기다립니다. 프로젝트별 작업의 마지막 성공 시각은 `~/.sponge/state/projects/<이름>/system-jobs.json`에, 실행 이력(LLM 호출 수·토큰)은 같은 폴더의 `system-jobs-runs.jsonl`에 남습니다(상태 폴더 정리처럼 전역 작업은 `~/.sponge/state/` 바로 아래 같은 이름의 파일). 지금 상태는 `sponge gateway status` 가 작업당 한 줄로 보여 줍니다:

```
  시스템 작업 distill: 프로젝트 3개 · 마지막 성공 10-20 04:01 · 다음 10-27 04:00 · 실행 중 · 연속 실패 중: daily(3회)
```

프로젝트 수, 가장 최근 성공, 가장 이른 다음 예정, 지금 도는지, 연속으로 실패 중인 프로젝트(있을 때만)입니다.
### setup에서 실행 방식 고르기

`sponge setup`은 채널 설정 뒤에 실행 방식을 묻습니다. 미리 골라져 있는 값은 이렇게 정해집니다: 이미 서비스가 등록돼 있으면 상시 모드, 아니면 Telegram을 켰을 때 상시 모드·그 외에는 세션 모드.

이미 설정이 있으면 `sponge setup`은 그 설정에서 시작합니다 — 공급자·기본 모델·도구·내장 스킬·Telegram이 선택된 채로 뜨고, API 키·봇 토큰·검색 키는 값을 보이지 않고 `설정됨 — 그대로 두려면 Enter`로 나옵니다(Enter면 유지, 새 값을 입력하면 교체). Telegram 토큰을 바꾸지 않았고 owner가 이미 저장돼 있으면 owner 확인 단계는 건너뜁니다. 위자드가 다루지 않는 설정(Telegram `inlineButtons`, `enabled: false`로 꺼 둔 공급자, 그 밖의 도구·채널 설정)은 다시 돌려도 지워지지 않습니다. [보관한 키](01-installation.md#비밀-값-보관-sponge-secret)도 같은 모양으로 나오며, 설정 파일에 남아 있던 키는 저장할 때 보관 자리로 [옮깁니다](01-installation.md#sponge-setup-이-키를-옮길-때).

| 고른 것 | 지금 상태 | setup이 하는 일 |
|---|---|---|
| 상시 모드 | 서비스 없음 | 실행 중인 Gateway가 있으면 내리고, 서비스를 등록하고, Gateway가 응답하는지 확인 |
| 상시 모드 | 서비스 있음 · Gateway 꺼짐 | 서비스를 다시 등록하고 응답 확인 |
| 상시 모드 | 서비스 있음 · Gateway 실행 중 | **재시작 / 그대로 두기**를 묻습니다 |
| 세션 모드 | 서비스 있음 | 서비스를 해제합니다 — 서비스 Gateway가 꺼지고 예약·Telegram이 멈춥니다 |
| 세션 모드 | 서비스 없음 · Gateway 꺼짐 | 아무것도 하지 않습니다. Gateway는 `sponge chat`이 띄웁니다 |
| 세션 모드 | 서비스 없음 · Gateway 실행 중 | **재시작 / 그대로 두기**를 묻습니다 |

- Telegram owner 확인 단계는 같은 봇 토큰을 쓰므로, 떠 있는 Gateway가 있으면 확인하는 동안 setup이 Gateway를 멈추고 이 단계를 떠나면(확인·이전·취소 모두) 다시 켭니다. 이 단계를 지난 setup에서는 이 질문을 하지 않고 Gateway를 재시작합니다.
- **재시작**을 고르면 새 설정이 바로 반영됩니다(실행 중인 작업은 끊깁니다). 상시 모드에서는 서비스 정의도 새로 씁니다. **그대로 두기**를 고르면 Gateway는 이전 설정으로 계속 돌고, 나중에 `sponge gateway restart`로 반영합니다.
- 서비스를 등록할 수 없는 환경(macOS·Linux가 아니거나 systemd 사용자 세션에 닿지 않음)에서는 상시 모드가 흐리게 보이고 고를 수 없습니다.
- 확인 화면에서 Enter를 누르기 전에는 아무것도 바뀌지 않습니다. Enter를 누른 뒤에는 저장과 적용이 끝날 때까지 Ctrl+C를 받지 않습니다(저장이 거부되면 다시 받습니다). 진행 화면에는 "최대 1분 정도"라고 나옵니다. 방금 띄운 세션 Gateway의 응답을 기다리면 아래 "응답 확인됨"처럼 최대 60초까지 걸릴 수 있기 때문입니다.

끝나면 결과 화면이 **적용 뒤의 실제 상태**를 보여 줍니다.

```
✓ 설정이 저장되었습니다
  실행 방식  상시 모드 (OS 서비스)
  Gateway    실행 중 (pid 4821) · 응답 확인됨
  끄려면     sponge gateway stop   (등록 해제: sponge gateway uninstall)
  로그       ~/.sponge/logs/gateway.log
  부트 로그  ~/.sponge/logs/daemon.log
```

"응답 확인됨"은 Gateway가 (방금 띄운 세션 Gateway가 살아 있으면 최대 60초, 아니면 15초) 안에 상태 조회에 답했다는 뜻입니다. 적용에 실패하면 `✗ 실행 방식을 적용하지 못했습니다 — <원인>`과 다시 시도할 명령이 나오고 `sponge setup`은 종료 코드 1로 끝납니다. 이때도 **설정은 저장돼 있습니다** — 위자드를 다시 돌릴 필요 없이 안내된 명령만 실행하면 됩니다.

Gateway를 띄우면서 알려야 할 것이 있으면 결과 화면 아래에 덧붙입니다 — 설정 파일이 손상됐다는 줄, 세션 모드로 띄웠는데 부트 로그를 남기지 못했다는 줄. 세션 모드 적용이 응답 없음으로 실패하면 부트 로그의 마지막 몇 줄과 경로가 `<원인>` 아래에 붙고, 부트 로그를 남기지 못했으면 그 사유가 대신 붙습니다.

### `sponge chat`이 알려 주는 것

시작할 때 한 줄:

- `Gateway 연결됨 (세션 모드|상시 모드)` — 이미 떠 있는 Gateway에 붙음
- `Gateway 시작함 (세션 모드)` — 새로 띄움
- `Gateway 서비스를 시작했습니다 (상시 모드)` — 상시 모드인데 꺼져 있어 서비스를 시작하고 붙음

종료할 때 한 줄: Gateway가 함께 종료됐으면 `Gateway가 종료되었습니다.`, 남은 사유가 없는데 다른 창의 CLI가 붙어 있을 수 있으면 `Gateway에 남은 상주 사유가 없습니다 — 붙어 있는 CLI가 없으면 곧 종료됩니다.`, 사유가 남아 있으면 pid와 **남은 사유**(Telegram 채널 · 예약 N건 · 실행 중인 작업 N건 · 시스템 작업 진행 중 N건)와 `sponge gateway stop` 안내를 보여 줍니다.

### 알림이 오는 곳

Gateway가 대화 밖에서 보내는 알림 — 예약 결과·보안 경고·구조 정리 제안·시스템 작업 연속 실패 — 은 **그 프로젝트를 열어 둔 CLI 창**으로 갑니다. 창이 하나도 없는 동안 도착한 것은 보관했다가 다음에 그 프로젝트로 `sponge chat`을 열 때 보여 줍니다. Telegram에서 만든 예약의 결과는 Telegram으로 갑니다(그 채팅이 다른 프로젝트로 옮겨 갔으면 CLI 보관함으로). 보관 건수와 표시 형식 → [02-cli-repl.md](02-cli-repl.md#-놓친-결과)

### Gateway가 떠 있는지 어떻게 판단하나

`sponge chat`·`sponge gateway start|restart|status|stop`·`sponge project new`는 같은 기준으로 판단합니다. 포트가 열려 있다는 것만으로는 Gateway라고 하지 않고, **pid 파일의 프로세스가 살아 있고, 상태 조회(`status`)에 답하고, 답한 pid가 pid 파일의 pid와 같을 때** 이 데이터 디렉토리의 Gateway가 실행 중이라고 봅니다.

| 상태 | 뜻 | `sponge chat`·`gateway start` |
|---|---|---|
| 실행 중 | 위 세 조건이 맞음 | 붙는다 / "이미 실행 중" |
| 꺼짐 | pid 파일도 응답도 열린 포트도 없음 | 실행 방식에 맞게 띄운다 |
| 뜨는 중이거나 멈춤 | pid 파일의 프로세스는 있는데 응답이 없음 | 죽이지도 새로 띄우지도 않고 최대 15초 기다린다. 끝내 답이 없으면 `sponge gateway restart`를 안내하고 실패한다 |
| 다른 Gateway | 이 포트에서 답하는 Gateway가 이 데이터 디렉토리의 것이 아님 | **거부**하고 종료 코드 1 |
| 다른 프로그램 | 응답은 없는데 포트가 열려 있음 | 띄우지 않고 종료 코드 1 |
| 버전이 다름 | 답은 오는데 CLI와 프로토콜이 맞지 않거나 빌드가 다르거나 CLI가 해석하지 못함 | **붙지 않는다.** 진행 중인 일이 없으면(실행 중인 작업 0건 · 다른 연결 0개 · pid 파일의 프로세스가 살아 있음) 지금 버전으로 한 번 다시 시작하고, 그렇지 않으면 안내만 하고 종료 코드 1 |

다른 Gateway가 같은 포트에서 답하면 이렇게 나옵니다. 붙으면 다른 프로젝트·세션으로 대화하게 되므로 붙지 않습니다:

```
[sponge] 포트 3000에서 다른 Gateway(pid 4821)가 응답하고 있습니다 — 이 데이터 디렉토리의 Gateway가 아닙니다.
  그 Gateway를 끄거나(kill 4821) 다른 포트를 쓰세요(PORT=<번호>).
```

다른 프로그램이 포트를 쓰고 있을 때는 "3000 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다"와 함께 `lsof -i :3000` 확인 안내가 나옵니다. 이 두 경우 `sponge gateway status`는 "실행 중 아님"과 `⚠` 줄로 알려 주고 종료 코드는 0입니다. sponge 대화의 셸 안에서처럼 pid 파일을 읽을 수 없으면(`EPERM`·`EACCES`) "확인할 수 없음"과 그 경로·오류 코드를 알리고 "실행 중 아님"으로 말하지 않으며, 종료 코드는 1입니다. `sponge gateway start`·`stop`·`restart`·`install`, `sponge setup`·`sponge chat`·`sponge project new`도 pid 파일을 읽을 수 없으면 같은 안내를 내고 아무것도 띄우거나 멈추지 않은 채 종료 코드 1로 끝납니다. 다만 이미 있는 설정 파일까지 읽을 수 없으면 `sponge setup`은 pid 파일을 보기 전에 설정 파일 안내를 냅니다. `sponge project new`도 같은 기준이라, 떠 있는 Gateway가 있으면 그 Gateway를 거쳐 만들고 꺼져 있으면 `sponge chat`처럼 Gateway를 먼저 띄운 뒤 만듭니다. 프로젝트는 언제나 Gateway가 만들기 때문에, 위처럼 거부되는 상태이거나 Gateway를 띄우지 못하면 만들지 않고 안내와 함께 종료 코드 1로 끝납니다. 이렇게 띄운 Gateway는 세션 모드라면 붙는 클라이언트가 없을 때 스스로 내려갑니다. pid 파일이 없어 Gateway를 띄우려는데 부트 로그를 쓰지 못하고(`EPERM`) 봉인 셸이면, "로그를 확인하세요" 대신 "이 셸에서는 Gateway 를 시작할 수 없습니다 — 대화 밖의 터미널에서 실행하세요"라고 알립니다. 첫 프로젝트를 만드는 흐름이 이 안내로 거부되면 이어서 `sponge chat`을 띄우지 않으므로 같은 안내가 두 번 나오지 않고, 종료 코드는 1입니다.

버전이 다른 Gateway는 이렇게 다룹니다. `sponge chat`·`gateway start`·`project new`가 같은 판단을 씁니다:

- **유휴** — 실행 중인 작업이 없고 다른 연결도 없으면 `버전이 다른 Gateway(pid N)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.`를 보여 주고 `sponge gateway restart`와 같은 방식으로 한 번 다시 시작한 뒤 이어서 진행합니다. 다시 시작해도 버전이 다르면(서비스 정의가 다른 설치를 가리키는 경우 등) 안내하고 멈춥니다 — `sponge gateway install`로 갱신하세요.
- **바쁨·판단 불가** — 진행 중인 작업이나 다른 연결이 있거나, 진행 중인 일을 알 수 없거나, 이 데이터 디렉토리의 Gateway인지 확인할 수 없으면 건드리지 않고 이유와 함께 안내합니다. 끝난 뒤 `sponge gateway restart`로 맞추세요.
- `sponge gateway status`는 같은 판단을 보여 주기만 하고 종료 코드는 0입니다.
- 같은 버전인지는 프로토콜 번호와 빌드 식별([`status`](gateway-rpc.md#status)의 `build`)로 가립니다. 소스 체크아웃에서는 실행되는 파일(코드·런타임 자원·가이드 문서·의존 선언)을 바꾼 커밋을 받았거나(예: `git pull`로 받은 버그 수정) 그 파일들을 커밋하지 않은 채 고쳤으면 다른 버전이고, 그 밖의 파일만 바꾼 커밋은 같은 버전입니다. 배포판은 패키지 버전이 식별입니다. CLI나 Gateway가 자기 식별을 읽지 못하면 프로토콜 번호로만 가리므로, 이때 코드 변경은 `sponge gateway restart`로 직접 반영하세요(예: 상시 모드 Gateway가 보호 폴더 안을 가리키는 체크아웃의 git을 읽지 못할 때). 읽지 못했다는 것은 `build.identity_unreadable` 경고로 남습니다 — CLI는 `~/.sponge/logs/cli.log`, Gateway는 `~/.sponge/logs/gateway.log`. Gateway가 자기 식별을 읽지 못했으면 `sponge gateway status`에도 그 사실과 원인(보호 폴더 안 `.git`을 서비스가 읽지 못함)을 한 줄로 알립니다.

### Gateway가 못 뜰 때

포트를 못 잡은 Gateway는 원인을 `gateway.log`에 남기고 코드 1로 스스로 종료합니다. 이미 떠 있는 Gateway의 pid 파일은 건드리지 않습니다. 상시 모드에서는 OS 서비스가 간격을 두고 다시 시도하므로 포트가 풀리면 저절로 복구됩니다.

세션 모드로 띄울 때의 출력(로거가 생기기 전의 설정 오류 포함)은 `~/.sponge/logs/gateway-boot.log`에 기록됩니다. 기동할 때마다 새로 쓰며 파일 권한은 본인만 읽고 쓰는 0600입니다. 방금 띄운 자식 프로세스가 살아 있는 동안은 최대 60초까지 기다리고(기계가 바쁘면 시작이 15초를 넘길 수 있습니다), 자식이 먼저 끝나면 기다리지 않고 즉시 돌아와서, 부트 로그의 마지막 몇 줄(5줄 이내, 줄당 300자)과 두 로그 경로를 보여 줍니다:

```
[sponge] Gateway 시작에 실패했습니다. 로그를 확인하세요: ~/.sponge/logs/gateway.log
  부트 로그: ~/.sponge/logs/gateway-boot.log
```

기다린 끝에도 응답이 없는데 이번 시작이 두 로그에 아무것도 남기지 않았다면, 빈 로그를 가리키는 대신 "기계가 바빠 시작이 늦어진 것으로 보입니다"라는 안내와 그 시점의 부하(load average 1·5·15분, CPU 수)를 보여 줍니다. 잠시 뒤 다시 실행하세요.

부트 로그의 내용은 그대로 보여 주므로 마스킹하지 않습니다. 부트 로그를 열 수 없어도(디렉토리가 막혀 있거나 권한 문제) Gateway는 그대로 뜨고, 기록하지 못했다는 한 줄만 알립니다(세션 모드 Gateway를 다시 띄우는 `sponge setup`도 같습니다).

### 관리 명령

```bash
sponge gateway status     # 실행 여부, pid, 실행 방식, 남은 사유, 로그 경로
sponge gateway start      # 꺼져 있으면 시작 (상시 모드면 서비스 시작)
sponge gateway stop       # 종료
sponge gateway restart    # 종료 후 다시 시작
sponge gateway install    # 실행 중인 Gateway를 먼저 내리고 OS 서비스로 등록·시작 (상시 모드로 전환)
sponge gateway uninstall  # 중지하고 서비스 등록 제거 (세션 모드로 복귀)
```

Gateway 가 자기 로그 파일에 쓰다 실패한 횟수가 0 보다 크면(디스크가 찼거나 권한이 막혀 로그가 멈춘 경우) `status` 가 "로그 파일 쓰기 실패 N회" 경고와 로그 경로를 한 줄로 보여 줍니다. 로그 쓰기 실패는 실행을 멈추지 않고 로그로 남길 수도 없기 때문에 이 줄이 유일한 신호입니다. 다른 저장소(대화 기록·세션 파일·모델 프로필 상태·예약 마지막 실행 기록·시스템 작업 상태·놓친 알림 보관함)의 쓰기 실패와 깨졌거나 읽지 못한 대화 목록·되돌리기 후보·구조 리뷰 기록도 `status`(와 `sponge chat` 접속 안내, `sponge doctor`)에 항목별 경고 줄로 나오고, 어느 파일인지는 `gateway.log` 에 있습니다. 쓰기 실패가 처음 생기면 소유자에게도 한 번 알립니다.

Telegram 같은 채널의 수신 폴링이 `restarting`(다시 연결하는 중)이나 `failed`(멈춤)이면 `status` 출력과 `sponge chat` 접속 안내에 채널 이름과 로그 경로를 담은 경고가 한 줄씩 나옵니다. 두 곳은 `health` 와 같은 값을 읽습니다.

상시 모드에서 설치된 서비스 정의 파일이 지금 버전의 `sponge gateway install` 이 쓸 정의와 다르면 `status` 가 "`sponge gateway install` 을 다시 실행해 갱신하세요" 경고와 정의 파일 경로를 한 줄로 보여 줍니다. Gateway 가 떠 있지 않을 때도 나옵니다. node·PATH·데이터 폴더처럼 설치한 환경에 따라 달라지는 값은 비교하지 않습니다.

`stop`은 `gateway.pid` 파일을 읽어 SIGTERM을 보내고, **프로세스가 실제로 끝난 것을 확인하고** 돌아옵니다(최대 7초). 그래서 `sponge gateway stop && sponge gateway start`나 `stop` 직후의 `sponge chat`이 거부되지 않습니다. 프로세스가 이미 죽어 있거나, 그 PID가 다른 프로그램에 재사용돼 Gateway가 아니면 신호를 보내지 않고 stale pid 파일만 정리하고 알립니다 — `kill -9`로 PID를 직접 찾을 필요가 없고, 무관한 프로그램이 꺼지지도 않습니다. 상시 모드에서 `stop`하면 "다음 로그인 때 다시 시작됩니다"라고 안내합니다. 알 수 없는 서브커맨드는 종료 코드 1입니다.

### 상시 실행 (OS 서비스)

재부팅·크래시 뒤에도 Gateway(Telegram 폴링·cron)를 살려 두려면 OS 서비스로 등록합니다(= 상시 모드). **본인 터미널에서** 실행하세요(에이전트의 bash로 하면 `LaunchAgents` 쓰기 승인이 필요합니다).

```bash
sponge gateway install     # 등록하고 바로 시작
sponge gateway status      # 등록·실행 상태, pid
sponge gateway uninstall   # 중지하고 제거
```

| OS | 방식 | 시작 시점 |
|----|------|-----------|
| macOS | launchd LaunchAgent (`~/Library/LaunchAgents/com.sponge.gateway.plist`) | **로그인 시** (로그인 전에는 뜨지 않음) |
| Linux | systemd user unit (`~/.config/systemd/user/sponge-gateway.service`) | 로그인 시 — 부팅 시 시작은 `loginctl enable-linger $USER` 한 번 필요 |
| Windows | 지원하지 않음 | — |

> Linux 의 서비스 등록(systemd)은 이번 버전에서 검증하지 않았습니다 — [설치 및 환경 설정](01-installation.md#필수-환경)

- **재기동 조건**: 비정상 종료(크래시·`kill -9`)만 OS가 되살립니다. `sponge gateway stop`은 의도된 종료라 되살리지 않습니다 — 서비스를 다시 올리려면 `sponge gateway start`(또는 다음 로그인).
- **macOS 에서 직전 기동 직후의 `restart`**: launchd 는 서비스를 60초 간격으로만 다시 올립니다. 직전 기동 60초 안에 `sponge gateway restart` 를 하면 안내 한 줄을 내고 그 간격이 찰 때까지 기다린 뒤 Gateway 가 응답하면 정상(종료 코드 0)으로 끝납니다. 그 사이에 `sponge gateway stop` 을 하면 아직 올라오지 않은 서비스를 내려 다시 뜨지 않게 합니다.
- **설정 오류는 되살리지 않습니다**: 설정 파일이 손상됐거나 `tool-policy.yaml` 이 틀려 Gateway 가 뜨지 않으면 종료 코드 78 로 끝납니다. 고치기 전에는 다시 띄워도 같은 이유로 끝나므로 Linux(systemd)는 다시 띄우지 않고, macOS(launchd)는 종료 코드로 멈출 수 없어 1분에 한 번만 다시 시도합니다(오래 돌다 크래시한 Gateway 는 바로 되살립니다). 파일을 고친 뒤 `sponge gateway restart` 로 바로 올리세요.
- **idle 종료 없음**: 서비스가 띄운 Gateway는 CLI 연결·예약 유무와 상관없이 스스로 종료하지 않습니다. 서비스 정의에 표지(`SPONGE_GATEWAY_SERVICE=1`)가 들어가기 때문입니다.
- **install 순서**: `install`은 이미 실행 중인 Gateway를 먼저 종료한 뒤 등록합니다. 종료가 확인되지 않으면 등록하지 않습니다.
- **다른 데이터 폴더의 등록은 바꾸지 않습니다**: 서비스는 계정에 하나뿐입니다. 이미 등록된 서비스가 다른 데이터 폴더(`SPONGE_DATA_DIR`)의 Gateway면 `install`·`uninstall`은 아무것도 바꾸지 않고 그 서비스의 데이터 폴더·포트·정의 파일을 알린 뒤 종료 코드 1로 끝납니다(아무것도 종료하지 않습니다). 그래도 바꾸려면 `--force`를 붙이세요(`sponge gateway install --force`). `sponge setup`에서 상시 모드를 골랐을 때도 같은 안내로 멈춥니다. 같은 데이터 폴더에서 `PORT`만 바꾼 재설치는 그대로 덮어씁니다.
- **응답 확인**: 등록한 뒤 Gateway가 실제로 응답하는지 기다려 확인합니다. 응답이 없으면 종료 코드 1로 끝나며 `daemon.log` 경로와 등록을 되돌리는 방법(`sponge gateway uninstall`)을 알려 줍니다(서비스 등록은 그대로 남습니다). `sponge setup`에서 상시 모드를 골랐을 때도 같습니다.
- **macOS 보호 폴더**: sponge가 `~/Documents`·`~/Desktop`·`~/Downloads` 아래에 있으면 서비스로 뜬 node가 보이지 않는 권한 창에서 멈춰 응답하지 않을 수 있습니다. 위 응답 확인이 실패하고 설치 위치가 그 아래면 원인 후보로 안내합니다 — sponge를 보호 폴더 밖(예: `~/sponge`)으로 옮겨 다시 설치하거나, 시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 권한에 node를 추가하세요.
- **환경변수**: `SPONGE_DATA_DIR`·`PORT`·`PATH`만 install 시점의 셸 값이 서비스 정의에 들어갑니다. `SPONGE_DATA_DIR` 가 상대 경로면 명령을 친 폴더 기준의 절대 경로로 바꿔 적습니다. **셸의 API 키는 전달되지 않습니다** — [`sponge setup`이나 `sponge secret`으로 보관한 값](01-installation.md#비밀-값-보관-sponge-secret), 또는 `~/.sponge/config/sponge.config.json`에 남은 키가 쓰입니다(셸에만 export한 키는 서비스가 못 봅니다).
- **로그**: 부트 실패는 `~/.sponge/logs/daemon.log`, 평소 구조화 로그는 기존 `gateway.log`.
- **갱신**: node 경로(nvm 등)·설치 위치·`PORT`가 바뀌면 `sponge gateway install`을 다시 실행하세요(멱등 — 덮어쓰고 재시작합니다). sponge를 새 버전으로 올린 뒤 `sponge gateway status`가 정의가 다르다고 알릴 때도 같습니다 — 다시 등록하기 전까지 서비스는 옛 정의로 뜨고, 새 버전이 서비스 기동에 더한 보호를 받지 못합니다. 서비스가 안 뜨면 먼저 `daemon.log`를 보세요.
- `sponge chat`은 이 데이터 디렉토리의 Gateway가 응답하면 그대로 붙고, 상시 모드에서 꺼져 있으면 서비스를 시작한 뒤 붙습니다. 서비스를 불필요하게 다시 시작하지 않습니다.

---

## 보안 — 외부에 노출할 때

기본값(`127.0.0.1` loopback 바인딩)에서는 **같은 기기의 프로세스만** 붙을 수 있어 인증이 필요 없습니다.
CLI가 이렇게 붙습니다.

외부에 열어도 `sponge chat`은 **같은 기기 전용**입니다 — 항상 `ws://localhost:<PORT>`로 붙습니다. 브라우저의 웹 페이지는 바인딩과 상관없이 붙을 수 없습니다 — 다른 탭의 웹 페이지가 Gateway에 붙지 못하도록, `Origin` 헤더를 보내는 연결(브라우저)은 모두 거부합니다. 원격에서 쓰려면 아래 토큰을 보내는 클라이언트를 직접 만들어야 합니다([클라이언트를 직접 만들려면](#클라이언트를-직접-만들려면)).

Gateway를 다른 기기에서도 접속 가능하게 열려면(예: `0.0.0.0` 바인딩, 원격 서버 배포) 바인딩 호스트(`SPONGE_HOST` 또는
`gateway.host`)와 **인증 토큰**을 함께 설정해야 합니다:

```bash
export SPONGE_HOST=0.0.0.0
export SPONGE_GATEWAY_TOKEN=<임의의 긴 랜덤 문자열>
# 또는 sponge.config.json: { "gateway": { "host": "0.0.0.0", "authToken": "..." } }
```

- **loopback 연결**은 토큰 유무와 무관하게 항상 신뢰됩니다.
- **원격(non-loopback) 연결**은 `connect` 핸드셰이크의 `authToken`이 설정한 토큰과 일치해야 인증됩니다. 토큰을 설정하지 않았거나
  일치하지 않으면 `system.ping`을 뺀 모든 메서드가 `connection not authenticated`로 거부됩니다 — 즉 토큰 없이 열어도 원격에서는
  쓸 수 없고, 토큰을 아는 쪽은 대화 세션·설정(API 키 포함)을 읽고 쓸 수 있습니다. 토큰을 길고 무작위로 만들고 새어 나가지 않게 하세요.
  인증되지 않은 원격 연결은 `system.ping` 용으로만 열려 있어, Gateway가 보내는 이벤트(예약 활동 등)도 받지 않고 Gateway를 계속 떠 있게 하지도 않습니다.
- 판정은 **소켓의 원격 주소**로 합니다. 같은 기기에서 도는 리버스 프록시 뒤에 Gateway를 두면 모든 연결이 loopback으로 보여
  인증 없이 신뢰되므로, 프록시를 쓸 때는 프록시 쪽에서 접근을 막아야 합니다.

`sponge security audit`로 이 설정을 포함한 보안 점검을 실행할 수 있습니다.

---

## 클라이언트를 직접 만들려면

CLI REPL과 Telegram 봇은 이미 이 프로토콜로 Gateway에 연결되어 있어, 일반적인 사용에는
아래 내용이 필요 없습니다. 자동화 스크립트를 짜거나 커스텀 클라이언트를 만들 때만 참조하세요.

→ 전체 RPC 프로토콜(핸드셰이크, 메서드별 payload, 에러 코드): [gateway-rpc.md](gateway-rpc.md)
