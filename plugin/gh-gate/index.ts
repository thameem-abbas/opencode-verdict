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

type Pending = { id: string; label: string; url: string; cmd: string; at: number }

const MUTATING: Array<[RegExp, string]> = [
  [/\bgh\s+pr\s+create\b/, "PR created"],
  [/\bgh\s+pr\s+merge\b/, "merge started"],
  [/\bgh\s+workflow\s+run\b/, "workflow dispatched"],
  [/\bgh\s+release\s+create\b/, "release started"],
  [/\bgit\s+push\b/, "push sent"],
]

const GH_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|actions\/runs\/\d+)/g
const TERMINAL = /^VERDICT=(GREEN|QUEUED|MERGED|CLOSED|FAILED|BLOCKED|QUEUE_DROPPED|CONFLICT|NOTFOUND)\b/m

/** `push 1797111194839` — an entry recorded without knowing the commit. */
const PLACEHOLDER = /^(pr|queue|run|push|deploy)\s+\d+$/
const GATE_VERB = /\bgate\s+(pr|queue|run|push|deploy|url)\b/

const MAX_AGE_MS = 6 * 60 * 60 * 1000
const MAX_REMINDERS = 3
const MAX_TOMBSTONES = 50
const GATE_SHELL_TIMEOUT = 900_000

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** Entries written before ids existed are keyed by their label and timestamp. */
function idOf(p: any): string {
  return typeof p?.id === "string" ? p.id : `${p?.label}|${p?.at}`
}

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

/**
 * Does a terminal verdict close this pending entry?
 *
 * Matching is deliberately conservative: a verdict retires the work it names,
 * never unrelated in-flight work of the same kind. A `push 1797…` placeholder
 * has no identity to match on, so any terminal `gate push` closes it.
 */
function isResolved(p: Pending, subject: string | undefined, verb: string | undefined, out: string): boolean {
  if (p.url && out.includes(p.url)) return true
  if (subject && p.label === subject) return true
  const pverb = p.cmd.match(GATE_VERB)?.[1]
  if (verb && pverb === verb && PLACEHOLDER.test(p.label)) return true
  return false
}

/** The plugin storage shares a sqlite database; a busy read must not lose an obligation. */
async function withRetry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  let last: any
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (error) {
      last = error
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 25 * (i + 1)))
    }
  }
  throw last
}

export default Plugin.define({
  id: "gh-gate",
  async setup(ctx) {
    // Retirement is recorded as a tombstone, not just by deleting the entry.
    // Two writers can race here (a reloaded plugin instance overlapping the
    // old one); deleting alone lets a stale instance write the entry back,
    // which left reminders nagging for hours. A tombstone is additive, so the
    // oldest writer cannot resurrect what a newer one has already resolved.
    async function tombstones(sessionID: string): Promise<string[]> {
      const raw: any = await withRetry(() => ctx.storage.get(`resolved/${sessionID}`))
      return Array.isArray(raw) ? raw.filter((x: any) => typeof x === "string") : []
    }

    async function loadPending(sessionID: string): Promise<Pending[]> {
      const raw: any = await withRetry(() => ctx.storage.get(`pending/${sessionID}`))
      if (!Array.isArray(raw)) return []
      const gone = new Set(await tombstones(sessionID))
      const cutoff = Date.now() - MAX_AGE_MS
      return raw
        .filter((p: any) => p && typeof p.at === "number" && p.at > cutoff && !gone.has(idOf(p)))
        .map((p: any) => ({ ...p, id: idOf(p) }))
    }

    /**
     * Merge, never replace. OpenCode can hold more than one live instance of a
     * plugin (config reloads, hot reloads), so two writers updating the same key
     * would otherwise each publish their own stale snapshot — dropping entries
     * one had just recorded and resurrecting ones the other had retired. Union by
     * id plus tombstone filtering makes concurrent writers non-destructive.
     */
    async function savePending(sessionID: string, incoming: Pending[]): Promise<void> {
      const byId = new Map<string, Pending>()
      for (const p of [...(await loadPending(sessionID)), ...incoming]) byId.set(p.id, p)
      const merged = Array.from(byId.values())
        .sort((a, b) => a.at - b.at)
        .slice(-MAX_REMINDERS)
      if (!merged.length) await withRetry(() => ctx.storage.remove(`pending/${sessionID}`))
      else await withRetry(() => ctx.storage.set(`pending/${sessionID}`, merged as any))
    }

    async function retire(sessionID: string, ids: string[]): Promise<void> {
      if (!ids.length) return
      const prev = await tombstones(sessionID)
      await withRetry(() =>
        ctx.storage.set(`resolved/${sessionID}`, Array.from(new Set([...prev, ...ids])).slice(-MAX_TOMBSTONES) as any),
      )
      await savePending(sessionID, await loadPending(sessionID))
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
          if (!TERMINAL.test(out)) return
          const subject = out.match(/^SUBJECT=(.+)$/m)?.[1]?.trim()
          const verb = command.match(GATE_VERB)?.[1]
          const closed = (await loadPending(event.sessionID))
            .filter((p) => isResolved(p, subject, verb, out))
            .map((p) => p.id)
          await retire(event.sessionID, closed)
          return
        }

        const hit = MUTATING.find(([re]) => re.test(command))
        if (!hit) return

        const urls = Array.from(new Set(out.match(GH_URL) ?? []))
        const watchers = urls.map(gateFor).filter(Boolean) as string[]

        const lines = [
          "",
          `[gate] ${hit[1]}. This turn is not finished until the async outcome has a verdict.`,
        ]
        const fresh: Pending[] = []
        if (watchers.length) {
          watchers.slice(0, 2).forEach((cmd, i) => {
            const url = urls[i]!
            lines.push(`  run: ${cmd}`)
            const label = url.includes("/pull/") ? `pr#${url.match(/\/pull\/(\d+)/)![1]}` : `run#${url.match(/runs\/(\d+)/)![1]}`
            fresh.push({ id: newId(), label, url, cmd, at: Date.now() })
          })
        } else if (/\bgit\s+push\b/.test(command)) {
          lines.push("  run: gate push $(git rev-parse HEAD)   # or the merge commit sha")
          fresh.push({ id: newId(), label: `push ${Date.now()}`, url: "", cmd: "gate push $(git rev-parse HEAD)", at: Date.now() })
        } else {
          lines.push("  run: gate pr <number>  /  gate queue <number>  /  gate pending")
        }
        lines.push("  `gate` always returns a verdict; report its VERDICT and exit code, never an assumption.")

        if (!appendToResult(event.result, lines.join("\n"))) return

        const list = await loadPending(event.sessionID)
        for (const p of fresh) if (!list.some((q) => q.label === p.label)) list.push(p)
        await savePending(event.sessionID, list.slice(-MAX_REMINDERS))
      } catch {
        // Never let bookkeeping break a tool call.
      }
    })

    // 3. the obligation is re-stated on every model request until it resolves.
    let warned = false
    await ctx.session.hook("context", async (event) => {
      try {
        const list = await loadPending(event.sessionID)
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
