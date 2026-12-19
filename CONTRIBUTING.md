# Contributing · 기여 안내

Thanks for your interest.
This page explains how to send feedback — right now this repository takes issues, not pull requests.

## How it works

- **Bugs and suggestions go in an issue.** There are templates for a bug report and a feature request; please fill them in.
- **Pull requests are not accepted for now.** This repository only carries released snapshots, and development happens in the maintainer's own development repository.
- **If you have a fix, describe it in the issue.** Attach an explanation or a patch to the issue; if we take it, it is implemented in the development repository and ships in a later release.
- **Responses can be slow.** This is maintained by one person; a first reply may take days.

## Running the tests

These are for reproducing or confirming a bug.
Node ≥ 22.12 and pnpm (the version in `package.json`'s `packageManager`).

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test        # unit
pnpm test:e2e    # end-to-end
```

Never include tokens, API keys or personal data in an issue or a patch.

Security problems: see [SECURITY.md](SECURITY.md) — do not open a public issue.

---

## 한국어

- **버그와 제안은 이슈로** 보내 주세요. 버그 제보·기능 제안 템플릿이 있으니 채워 주세요.
- **지금은 PR 을 받지 않습니다.** 이 저장소에는 릴리스된 스냅숏만 올라오고, 개발은 관리자의 개발 저장소에서 합니다.
- **고친 코드가 있으면 이슈에 설명을 붙여 주세요.** 설명이나 패치를 이슈에 붙이면, 받아들일 때 개발 저장소에서 구현해 이후 릴리스에 싣습니다.
- **응답이 느릴 수 있습니다.** 한 사람이 관리해서 첫 답장이 며칠 걸릴 수 있습니다.
- 버그를 재현하거나 확인할 때는 위 명령(`pnpm typecheck`·`pnpm test`·`pnpm test:e2e`)으로 테스트를 돌립니다.
- 토큰·API 키·개인 정보는 이슈나 패치에 넣지 마세요.
- 보안 문제는 공개 이슈 대신 [SECURITY.md](SECURITY.md) 를 보세요.
