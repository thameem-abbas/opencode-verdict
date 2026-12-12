import { Plugin } from "@opencode/plugin"

/**
 * gh-gate — keeps asynchronous GitHub work visible to the agent.
 *
 * The `gate` CLI (see the `gate` skill) does the deterministic waiting. This
 * plugin makes sure the wait actually happens in the turn that started it:
 *
 *   1. raises the shell timeout for `gate` commands so one call can finish;
 *   2. after a mutating git/gh command, attaches the exact follow-up command
 *      to the tool result (the model cannot read "PR created" without it);
 *   3. re-injects any unfinished gate into every model request for the session,
 *      so it survives tool churn, long turns, and compaction.
 *
 * Nothing here mutates GitHub. Removing the plugin's entry from opencode.json
 * disables all of it.
 */

type Pending = { label: string; url: string; cmd: string; at: number }

const MUTATING: Array<[RegExp, string]> = [
  [/\bgh\s+pr\s+create\b/, "PR created"],
  [/\bgh\s+pr\s+merge\b/, "merge started"],
  [/\bgh\s+workflow\s+run\b/, "workflow dispatched"],
  [/\bgh\s+release\s+create\b/, "release started"],
  [/\bgit\s+push\b/, "push sent"],
]

const GH_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|actions\/runs\/\d+)/g
const TERMINAL = /^VERDICT=(GREEN|QUEUED|MERGED|CLOSED|FAILED|BLOCKED|QUEUE_DROPPED|CONFLICT|NOTFOUND)\b/m

const MAX_AGE_MS = 6 * 60 * 60 * 1000
const MAX_REMINDERS = 3
const GATE_SHELL_TIMEOUT = 900_000

function textOf(result: any): string {
  const c = result?.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n")
  if (typeof result?.output === "string") return result.output
  return ""
}

function appendToResult(result: any, extra: string): boolean {
  const c = result?.content
  if (typeof c === "string") {
    result.content = `${c}\n${extra}`
    return true
  }
  if (Array.isArray(c)) {
    result.content = [...c, { type: "text", text: extra }]
    return true
  }
  if (typeof result?.output === "string") {
    result.output = `${result.output}\n${extra}`
    return true
  }
  result.content = extra
  return true
}

/** gate command for a URL, or undefined when the URL has no watcher. */
function gateFor(url: string): string | undefined {
  const pr = url.match(/\/pull\/(\d+)/)
  if (pr) return `gate url ${url}`
  const run = url.match(/\/actions\/runs\/(\d+)/)
  if (run) return `gate run ${run[1]}`
  return undefined
}

export default Plugin.define({
  id: "gh-gate",
  async setup(ctx) {
    const store = {
      async load(sessionID: string): Promise<Pending[]> {
        const raw: any = await ctx.storage.get(`pending/${sessionID}`)
        if (!Array.isArray(raw)) return []
        const cutoff = Date.now() - MAX_AGE_MS
        return raw.filter((p: any) => p && typeof p.at === "number" && p.at > cutoff) as Pending[]
      },
      async save(sessionID: string, list: Pending[]): Promise<void> {
        if (!list.length) await ctx.storage.remove(`pending/${sessionID}`)
        else await ctx.storage.set(`pending/${sessionID}`, list as any)
      },
    }

    // 1. one `gate` call must be able to outlive the default shell timeout.
    await ctx.shell.hook("create.before", (event) => {
      try {
        if (!/(^|[^\w-])gate\s/.test(event.command)) return
        if (event.timeout < GATE_SHELL_TIMEOUT) event.timeout = GATE_SHELL_TIMEOUT
      } catch {}
    })

    // 2. make the follow-up command part of the tool result itself.
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        if (event.status !== "completed") return
        const input: any = event.input ?? {}
        const command: string = event.tool === "shell" ? (input.command ?? "") : (input.code ?? "")
        if (!command) return
        const out = textOf(event.result)

        // A gate finished: retire the pending entries it covers.
        if (/(^|[^\w-])gate\s/.test(command)) {
          const verdict = out.match(/^VERDICT=(\w+)/m)
          if (!verdict || !TERMINAL.test(out)) return
          const subject = out.match(/^SUBJECT=(.+)$/m)?.[1]?.trim()
          const verb = command.match(/\bgate\s+(pr|queue|run|push|deploy|url)\b/)?.[1]
          const list = await store.load(event.sessionID)
          const keep = list.filter((p) => {
            if (subject && p.label === subject) return false
            if (verb === "url") return !(p.url && out.includes(p.url))
            if (verb && p.cmd.startsWith(`gate ${verb}`)) return false
            return true
          })
          await store.save(event.sessionID, keep)
          return
        }

        const hit = MUTATING.find(([re]) => re.test(command))
        if (!hit) return

        const urls = Array.from(new Set(out.match(GH_URL) ?? []))
        const watchers = urls.map(gateFor).filter(Boolean) as string[]
        const list = await store.load(event.sessionID)

        const lines = [
          "",
          `[gate] ${hit[1]}. This turn is not finished until the async outcome has a verdict.`,
        ]
        if (watchers.length) {
          watchers.slice(0, 2).forEach((cmd, i) => {
            const url = urls[i]!
            lines.push(`  run: ${cmd}`)
            const label = url.includes("/pull/") ? `pr#${url.match(/\/pull\/(\d+)/)![1]}` : `run#${url.match(/runs\/(\d+)/)![1]}`
            if (!list.some((p) => p.label === label)) list.push({ label, url, cmd, at: Date.now() })
          })
        } else if (/\bgit\s+push\b/.test(command)) {
          lines.push("  run: gate push $(git rev-parse HEAD)   # or the merge commit sha")
          list.push({ label: `push ${Date.now()}`, url: "", cmd: "gate push $(git rev-parse HEAD)", at: Date.now() })
        } else {
          lines.push("  run: gate pr <number>  /  gate queue <number>  /  gate pending")
        }
        lines.push("  `gate` always returns a verdict; report its VERDICT and exit code, never an assumption.")

        if (appendToResult(event.result, lines.join("\n"))) {
          await store.save(event.sessionID, list.slice(-MAX_REMINDERS))
        }
      } catch {
        // Never let bookkeeping break a tool call.
      }
    })

    // 3. the obligation is re-stated on every model request until it resolves.
    let warned = false
    await ctx.session.hook("context", async (event) => {
      try {
        const list = await store.load(event.sessionID)
        if (!list.length) return
        const body = list
          .slice(0, MAX_REMINDERS)
          .map((p) => `- ${p.label}${p.url ? ` (${p.url})` : ""}: run \`${p.cmd}\``)
          .join("\n")
        event.system.push({
          type: "text",
          text: [
            "[gate] Unfinished async GitHub work in this session.",
            body,
            "Do not report completion, and do not call the PR/merge/deploy 'done', before a `gate` command returns a VERDICT. If it returns TIMEOUT, report the URL and the pending items.",
          ].join("\n"),
        })
      } catch (error) {
        if (!warned) {
          warned = true
          console.error("gh-gate: context hook failed", error)
        }
      }
    })
  },
})
