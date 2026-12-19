---
name: github
description: Interact with GitHub using the `gh` CLI. Use `gh issue`, `gh pr`, `gh run`, and `gh api` for issues, PRs, CI runs, and advanced queries.
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---

# GitHub Skill

Use the `gh` CLI to interact with GitHub. Always specify `--repo owner/repo` when not in a git directory, or use URLs directly.

## Pull Requests

Check CI status on a PR:

```bash
gh pr checks 55 --repo owner/repo
```

List recent workflow runs:

```bash
gh run list --repo owner/repo --limit 10
```

View a run and see which steps failed:

```bash
gh run view <run-id> --repo owner/repo
```

View logs for failed steps only:

```bash
gh run view <run-id> --repo owner/repo --log-failed
```

## Issues

List open issues:

```bash
gh issue list --repo owner/repo --state open
```

View an issue:

```bash
gh issue view <number> --repo owner/repo
```

Create an issue:

```bash
gh issue create --title "Title" --body "Body" --repo owner/repo
```

## Advanced API queries

Get PR reviews:

```bash
gh api repos/owner/repo/pulls/<number>/reviews
```

Get workflow run jobs:

```bash
gh api repos/owner/repo/actions/runs/<run-id>/jobs
```

## Tips

- Use `--json` flag to get machine-readable output: `gh pr list --json number,title,state`
- Pipe to `jq` for filtering: `gh pr list --json number,title | jq '.[] | select(.title | contains("fix"))'`
- Use `-w` flag to open in browser: `gh pr view 55 -w`
