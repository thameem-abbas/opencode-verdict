# opencode-verdict

Deterministic waits for asynchronous GitHub outcomes in [OpenCode](https://opencode.ai).

The repository is `opencode-verdict`; the command it installs is `gate`, because you type it.

Coding agents finish a turn the moment `gh pr create` prints a URL — "the PR is up" — and leave CI,
the merge queue and the deployment unverified. Prompt instructions do not fix this, because nothing
in the harness prevents the turn from ending.

`gate` moves the waiting into one bounded command that always returns a verdict, and a small OpenCode
plugin keeps that obligation in front of the model until it is resolved.

```
VERDICT=FAILED
SUBJECT=pr#257
SHA=d60c211722cdd38b5368323850930992413c9037
URL=https://github.com/owner/repo/pull/257
DETAIL=failing checks: build
NEXT=gh pr checks 257 --json name,link  (fix, push, re-run this gate)
```

## What is in the box

| Path | What it is |
| --- | --- |
| `bin/gate` | The CLI. One subcommand per kind of asynchronous outcome. |
| `skills/gate/SKILL.md` | OpenCode skill: which command maps to which action, and the verdict contract. |
| `plugin/gh-gate/index.ts` | OpenCode plugin: raises the shell timeout for `gate`, attaches the follow-up command to tool results, and re-injects unfinished gates into every model request. |
| `agents/AGENTS.md.snippet` | Optional always-on rule for `AGENTS.md`. |
| `test/pr-verdicts.sh` | Verdict matrix against a stubbed `gh` (no network, no repo). |

## Install

Requires `bash` 4+, `jq`, and an authenticated `gh`.

```sh
git clone https://github.com/thameem-abbas/opencode-verdict.git
cd opencode-verdict
./install.sh            # copies into ~/.local/bin and ~/.config/opencode
```

Then add the plugin to `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "plugins": ["/home/YOU/.config/opencode/plugins/gh-gate"]
}
```

`./install.sh --print-config` prints the exact entry for your home directory. Optionally append
`agents/AGENTS.md.snippet` to `~/.config/opencode/AGENTS.md`.

## Usage

| Need | Command |
| --- | --- |
| after `gh pr create` | `gate pr <n>` |
| after arming auto-merge, or "is it queued/merged yet" | `gate queue <n>` |
| after `gh pr merge` | `gate queue <n>` (or `gate pr <n> --require merged`) |
| after `git push` to a branch with CI | `gate push <sha>` |
| post-merge main CI, image publish | `gate push <merge-sha>` |
| after `gh workflow run` | `gate run <run-id>` or `gate push <sha> --workflow <name>` |
| deployment / Pages / release | `gate deploy <sha> --env <name>` |
| handed any GitHub URL | `gate url <url>` |
| resuming, unsure what is in flight | `gate pending` |

Flags: `--repo owner/name`, `--timeout SECONDS` (default 480), `--interval SECONDS`, `--require
green|merged`, `--workflow NAME`, `--env NAME`, `--json`.

Typical chain:

```sh
open_sha=$(git rev-parse HEAD)
git push -u origin HEAD
n=$(gh pr create --fill --json number -q .number)

gate pr "$n"                                     # green or not
gh pr merge "$n" --auto --squash
gate queue "$n"                                  # position, then MERGED
gate push "$(gh pr view "$n" --json mergeCommit -q .mergeCommit.oid)"
gate deploy "$(gh pr view "$n" --json mergeCommit -q .mergeCommit.oid)" --env production
```

## Verdicts and exit codes

Stable across subcommands, so a script (or a model) branches on the code, not on prose.

| Code | Verdict | Meaning |
| --- | --- | --- |
| 0 | `GREEN` `QUEUED` `MERGED` `CLOSED` | decided; nothing left to wait for |
| 10 | `FAILED` | a check, run or deployment failed |
| 11 | `BLOCKED` `QUEUE_DROPPED` | needs a human or a review fix |
| 12 | `CONFLICT` | merge conflict |
| 20 | `TIMEOUT` | still in flight at the deadline |
| 30 | `NOTFOUND` | nothing to watch; the assumption was wrong |
| 40 | `ERROR` | auth or usage problem |

`TIMEOUT` is deliberate: the command exits *before* the shell kills it, so the caller always gets a
truthful answer instead of an ambiguous failure. Re-run to keep waiting.

## What the plugin adds

1. **Timeout headroom.** `gate`'s 8-minute deadline would exceed a default shell timeout, so the
   plugin raises the shell timeout for `gate` commands.
2. **Result annotation.** After `gh pr create`, `gh pr merge`, `git push`, `gh workflow run` or
   `gh release create`, the tool result comes back with the matching `gate` command appended, and
   the URL is recorded as pending.
3. **Per-request reminder.** While anything is pending, each model request gets a short system block
   naming the unfinished work and the command that resolves it. It survives long turns, tool churn
   and compaction, and is retired by a terminal verdict.

Nothing in the plugin mutates GitHub. Removing its `plugins` entry disables all of it; `bin/gate`
keeps working on its own.

## Design notes

- **Wait in bash, remember in the plugin, guarantee in the repo.** A blocking call is only
  deterministic while it is in flight; the plugin makes the obligation un-forgettable; required
  status checks and branch protection are what actually stop a bad merge.
- **Verdicts come from GitHub's own classifier.** `gate pr` reads `gh pr checks` buckets, which
  collapse superseded runs to the latest attempt per check name — raw `statusCheckRollup` reports
  stale `CANCELLED` runs as failures.
- **Merge queue aware.** `gate queue` reports `mergeQueueEntry` state, position and ETA, and detects
  a PR that leaves the queue without merging.
- **Merge commit, not head.** After a squash merge, `gate` reports and hands over
  `mergeCommit.oid`, because the head SHA has no post-merge runs.
- **Retirement is monotone.** Resolving a gate writes a tombstone and filters it out on
  read, and writes to the pending list merge by id instead of replacing it. OpenCode can
  hold more than one live plugin instance after a config or hot reload; with plain
  read-modify-write, a stale instance silently undid retirements and reminders nagged
  for hours. A tombstone cannot be un-written by an older writer.
- **Show the obligation before touching storage.** The follow-up command is appended to
  the tool result first; a storage failure can cost the reminder, never the annotation.

## Limitations

- OpenCode has no `session.stopping` hook, so this is "cannot be forgotten" rather than "cannot end
  the turn". A model that ignores the injected reminder can still stop early.
- `gate` is read-only: it never merges, pushes, edits or deploys.
- Pending state expires after 6 hours and lives in the plugin's storage; `gate pending` covers the
  CLI-side view across sessions on the same host.

## Development

```sh
./test/pr-verdicts.sh      # nine verdict cases, stubbed gh, no network
```

## License

MIT
