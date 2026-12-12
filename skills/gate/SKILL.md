---
name: gate
description: Wait for asynchronous GitHub outcomes (PR checks, merge queue, workflow runs, deployments) with one bounded command that always returns a verdict. Use whenever a task creates a PR, merges, pushes to a monitored branch, dispatches a workflow, deploys, or asks whether CI/a merge/a deployment is done.
---

# gate: never report an async outcome without a verdict

`gate` blocks until the outcome is decided or its deadline passes, then prints a
verdict and exits with a code. One call replaces the poll/sleep loop.

**Rule:** a turn may not end with "the PR is up", "merged", "queued for merge",
"deployed", or "CI is running". It ends with a `VERDICT=` line and the exit code
that belongs to it. If the verdict is `TIMEOUT`, say so and give the URL — never
extrapolate success.

## Pick the command

| You just did / need to know | Command |
|---|---|
| `gh pr create` | `gate pr <pr>` |
| armed auto-merge, or asked "is it merged yet", "is it queued" | `gate queue <pr>` |
| `gh pr merge` | `gate queue <pr>` (or `gate pr <pr> --require merged`) |
| `git push` to a branch with CI | `gate push <sha>` |
| `git push` to main / post-merge | `gate push <merge-sha>` |
| `gh workflow run` / dispatch | `gate run <run-id>` or `gate push <sha> --workflow <name>` |
| deployment, Pages, image publish, release job | `gate deploy <sha> --env <environment>` |
| you were handed any GitHub URL | `gate url <url>` |
| resuming a session, not sure what was left running | `gate pending` |

Add `--json` for one machine-readable object. Add `--repo owner/name` when the
current directory is not the repository.

## Exit codes (the contract)

| Code | Verdict | Meaning |
|---|---|---|
| 0 | `GREEN` / `QUEUED` / `MERGED` / `CLOSED` | decided, nothing left to wait for |
| 10 | `FAILED` | a check, run, or deployment failed — read logs and fix |
| 11 | `BLOCKED` / `QUEUE_DROPPED` | needs a human or a review fix |
| 12 | `CONFLICT` | merge conflict — rebase and push |
| 20 | `TIMEOUT` | still in flight; report it with the URL, do not claim success |
| 30 | `NOTFOUND` | nothing to watch; the assumption was wrong |
| 40 | `ERROR` | auth or usage problem — fix that first |

After a `TIMEOUT`: report the URL and the pending items, then either re-run the
same command once or stop and hand back. Do not busy-loop it.

## Correct sequences

```bash
# PR: create -> gate -> merge -> follow the merge -> verify main
pr=$(gh pr create --fill --json number -q .number)
gate pr "$pr" --timeout 480 || exit $?
gh pr merge "$pr" --auto --squash
gate queue "$pr" --timeout 600
gate push "$(gh pr view "$pr" --json mergeCommit -q .mergeCommit.oid)" --timeout 480
```

`openSHA=$(git rev-parse HEAD)` before a push, then `gate push "$openSHA"`.

## Notes

- Deadlines stay under the shell timeout; the `gh-gate` plugin raises the shell
  timeout for `gate` commands, so the default `--timeout 480` fits in one call.
- `gate pending` lists watches started from this host (including other sessions)
  so a resumed or compacted session can pick up unfinished work.
- `gate queue` follows the GitHub merge queue and reports queue position and ETA.
- `gate` is read-only: it never merges, pushes, or edits anything.
