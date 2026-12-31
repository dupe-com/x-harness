// Context coach (Claude Code only): when the context window crosses your yellow or red tier,
// say so once (a toast, plus a note riding on the next prompt so Claude raises it)
// and keep a band above the prompt with a one-key /handoff until it is dismissed or the context shrinks.
// Thresholds share the same setting as `x-harness statusline` (`src/context-tiers.mjs`):
//   1. X_HARNESS_CONTEXT_YELLOW / X_HARNESS_CONTEXT_RED env vars
//   2. ~/.config/x-harness/config.json  ({ "context": { "yellow": 200000, "red": 300000 } })
//   3. Defaults: 200_000 (yellow), 300_000 (red)
// Auto handoff, off unless set (X_HARNESS_CONTEXT_AUTO_HANDOFF, or `context.autoHandoffPercent`
// in the same file): at that share of the window Claude is asked to write its handoff, then the
// conversation is cleared and a fresh one continues from it.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AutoHandoff, ContextTier, WrittenHandoff } from '../types'

const DEFAULT_YELLOW_AT = 200_000
const DEFAULT_RED_AT = 300_000
const BIG_GRAB_AT = 20_000

let YELLOW_AT = DEFAULT_YELLOW_AT
let RED_AT = DEFAULT_RED_AT
let AUTO_AT: number | null = null

// Requests per crossing. Each costs a turn, and one that keeps leading nowhere (the write is
// denied, /handoff is not installed) must not run on with nobody there.
const MAX_ASKS = 3
// A session that a swap started has to begin below this share of the line to swap again, so
// each one has room to do some work.
const ROOM = 0.8

// These outlive /clear, which starts no `session.start` and keeps the module loaded.
let isClearing = false
let wasKept = false
let isCalledOff = false
let startedBySwap = false

function positiveInt(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

async function refreshSharedThresholds($: Host): Promise<void> {
  try {
    const [envYellow, envRed, envAuto, xdg, home] = await Promise.all([
      $.env.get('X_HARNESS_CONTEXT_YELLOW').catch(() => undefined),
      $.env.get('X_HARNESS_CONTEXT_RED').catch(() => undefined),
      $.env.get('X_HARNESS_CONTEXT_AUTO_HANDOFF').catch(() => undefined),
      $.env.get('XDG_CONFIG_HOME').catch(() => undefined),
      $.env.get('HOME').catch(() => undefined),
    ])

    let fileYellow: number | null = null
    let fileRed: number | null = null
    let fileAuto: unknown
    if (xdg || home) {
      const base = (xdg || `${home}/.config`).replace(/\/+$/, '')
      const raw = await $.fs.read(`${base}/x-harness/config.json`).then(String, () => '')
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          fileYellow = positiveInt(parsed?.context?.yellow)
          fileRed = positiveInt(parsed?.context?.red)
          fileAuto = parsed?.context?.autoHandoffPercent
        } catch {
          // Ignore malformed config
        }
      }
    }

    const yellow = positiveInt(envYellow) ?? fileYellow ?? DEFAULT_YELLOW_AT
    const rawRed = positiveInt(envRed) ?? fileRed ?? DEFAULT_RED_AT
    YELLOW_AT = yellow
    RED_AT = rawRed > yellow ? rawRed : Math.max(yellow + 50_000, DEFAULT_RED_AT)
    // An env value of 0 turns off what the file turns on, for one session.
    const percent = positiveInt(envAuto ?? fileAuto)
    AUTO_AT = percent !== null && percent >= 1 && percent < 100 ? percent : null
  } catch {
    // Keep defaults if host API is unavailable
  }
}

const COORDINATING = new Set(['coordinator', 'orchestrator'])
const ROLES = new Set(['solo', 'builder', ...COORDINATING])
// The folder rule x-harness falls back to (`fallbackRole` in src/workstream.mjs).
const COORDINATING_FOLDER = /(^|\/)(coordinator|orchestrator|[^/]+-(coord|orch))(\/|$)/i

/** Whether this session runs others: its role lives in the conversation, which a swap would drop. */
async function isCoordinating($: Host, cwd: string): Promise<boolean> {
  const role = String((await $.env.get('X_HARNESS_ROLE').catch(() => undefined)) ?? '').trim().toLowerCase()
  return ROLES.has(role) ? COORDINATING.has(role) : COORDINATING_FOLDER.test(cwd)
}

// Prompts a person sent, here or from their phone or an SDK host: the note rides on
// the next one so Claude raises it with them, not inside some background turn.
const PERSON = new Set(['composer', 'bridge', 'sdk'])

// Where /handoff writes: handoff-path.sh prints <root>/<slug>.<hash>/latest.md, with a
// 12-hex hash. CLAUDE_HANDOFF_DIR can move the root anywhere, so match the tail only.
const HANDOFF_FILE = /\.[0-9a-f]{12}\/latest\.md$/

const RANK: Record<ContextTier, number> = { green: 0, yellow: 1, red: 2 }

const tier = atom({ plugin: 'context-coach', key: 'tier' } as const, 'green' as ContextTier)
const tokens = atom({ plugin: 'context-coach', key: 'tokens' } as const, 0)
const dismissed = atom({ plugin: 'context-coach', key: 'dismissed' } as const, null as ContextTier | null)
const pendingNote = atom({ plugin: 'context-coach', key: 'pendingNote' } as const, null as string | null)
const lastTools = atom({ plugin: 'context-coach', key: 'lastTools' } as const, [] as string[])
const handoffReady = atom({ plugin: 'context-coach', key: 'handoffReady' } as const, false)
const auto = atom({ plugin: 'context-coach', key: 'auto' } as const, 'off' as AutoHandoff)
const asks = atom({ plugin: 'context-coach', key: 'asks' } as const, 0)
const swapTo = atom({ plugin: 'context-coach', key: 'swapTo' } as const, null as WrittenHandoff | null)

export function tierFor(n: number): ContextTier {
  if (n >= RED_AT) return 'red'
  if (n >= YELLOW_AT) return 'yellow'
  return 'green'
}

export function short(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n)
}

function noteFor(next: ContextTier, n: number): string {
  const yellowLabel = short(YELLOW_AT)
  const redLabel = short(RED_AT)
  if (next === 'red') {
    return `[context-coach] This session's context just reached ~${short(n)} tokens, the team's red tier (${redLabel}+), where answer quality is degraded. Tell the user now. Finish what this message asks, then run /handoff so the handoff document is drafted and ready. Do not run /clear; the user does that.`
  }
  return `[context-coach] This session's context just reached ~${short(n)} tokens, the team's yellow tier (${yellowLabel}–${redLabel}), where answer quality starts to slip. At the next natural break, tell the user and suggest finishing the current chunk, then running /handoff.`
}

function distance(n: number): string {
  if (n >= RED_AT) return `${short(n - RED_AT)} past the ${short(RED_AT)} red line`
  if (n >= YELLOW_AT) return `${short(RED_AT - n)} to go before the ${short(RED_AT)} red line`
  return `${short(YELLOW_AT - n)} to go before the ${short(YELLOW_AT)} yellow line`
}

type Host = EngineInterface

function askFor(percent: number): string {
  return `[context-coach] Auto handoff: this session has used ${percent}% of its context window, and the limit set is ${AUTO_AT}%. Finish the step in hand and start nothing new. Wait for background agents that are still running, or record in the handoff what they were doing. Then run /handoff and write the file it names with the Write tool, as the last thing you do this turn. If you need something from the user, put the question in the handoff and the next session will ask it. Do not run /clear and do not start or close any session or pane, whatever other instructions say about restarting: once you stop, this conversation is cleared and a fresh one continues from the handoff.`
}

function continueFrom(path: string): string {
  return `[context-coach] The previous session reached its context limit and handed its work to you. Its handoff is ${path}: read it if it is not already above. Carry on from its first next step without waiting for the user. It records state, not approval: where it says the user has to decide or approve something, ask and stop. If nothing is left to do, say so and stop.`
}

/** The auto handoff line in tokens. Measured on the window /context shows, which compaction fills
 *  first: a share of the model's full window can sit past the point where compaction runs. */
async function autoLine($: Host): Promise<{ at: number; window: number } | null> {
  if (AUTO_AT === null) return null
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const window = context.breakdown?.rawMaxTokens ?? context.window
  return { at: Math.round((window * AUTO_AT) / 100), window }
}

async function observeAuto($: Host, n: number): Promise<void> {
  const state = await read($, auto)
  if (AUTO_AT === null || state === 'asking' || state === 'asked') return
  const line = await autoLine($)
  if (!line) return
  if (n < line.at) {
    if (startedBySwap && n >= line.at * ROOM) return
    await update($, asks, () => 0)
    await update($, auto, () => 'armed')
    return
  }
  // Never seen below the line, so a fresh session could start above it too, and swap forever.
  if (state !== 'armed') return
  if ((await read($, asks)) >= MAX_ASKS) {
    await giveUp($, `Auto handoff is off until the context shrinks: ${MAX_ASKS} requests led to no handoff it could use.`)
    return
  }

  await update($, asks, count => count + 1)
  await update($, auto, () => 'asking')
  $.ui.toast(`Context passed ${AUTO_AT}%: handing off to a fresh session (Esc cancels)`)
  // Not awaited: it enters after this step's tool calls, or starts the next turn.
  // That can take as long as the tool call under way, so an Esc pressed meanwhile stands.
  const settle = (to: AutoHandoff) => update($, auto, now => (now === 'asking' ? to : now))
  void $.prompt.submit({ text: askFor(Math.round((n / line.window) * 100)), wait: false }).then(
    sent => settle(sent.drop === undefined ? 'asked' : 'armed'),
    () => settle('armed'),
  )
}

/** Off until the context shrinks, with the reason on screen. */
async function giveUp($: Host, why: string): Promise<void> {
  await update($, swapTo, () => null)
  await update($, auto, () => 'off')
  $.ui.toast(why)
}

/** Work came after the handoff was written, so it is out of date: ask for a new one. */
async function dropSwap($: Host): Promise<void> {
  if ((await read($, swapTo)) === null) return
  isCalledOff = true
  await update($, swapTo, () => null)
  await update($, auto, now => (now === 'asked' ? 'armed' : now))
}

/** When the file was last written, or null when that cannot be told. */
async function writtenAt($: Host, path: string): Promise<number | null> {
  const stat = await $.fs.stat(path).catch(() => null)
  // A refused look answers `other` with a time of 0 instead of rejecting.
  return stat?.kind === 'file' && stat.mtimeMs > 0 ? stat.mtimeMs : null
}

/** Every session in a folder, Codex and agy too, shares one latest.md: is it still ours to take? */
async function whyNotOurs($: Host, { path, mtimeMs }: WrittenHandoff): Promise<string | null> {
  const now = await writtenAt($, path)
  if (now === null) return 'its handoff file is gone or cannot be read'
  if (now !== mtimeMs) return 'another session wrote over its handoff'
  // The pickup hooks record the file they loaded by its time in whole seconds (src/memory.mjs).
  const marker = await $.fs.read(path.replace(/latest\.md$/, '.picked-up')).then(String, () => '')
  return marker.trim() === String(Math.floor(now / 1000)) ? 'another session already picked up its handoff' : null
}

async function takeOver($: Host, handoff: WrittenHandoff): Promise<void> {
  if (isClearing) return
  isClearing = true
  wasKept = false
  isCalledOff = false
  try {
    const problem = await whyNotOurs($, handoff)
    if (problem !== null) {
      await giveUp($, `This conversation was not cleared: ${problem}. Run /handoff again if you still want a fresh session.`)
      return
    }
    // Esc or new work may have come while the file was checked.
    if (isCalledOff) return
    // /clear rather than $.session.load({}): the command queues until the session has settled.
    await $.command.run({ command: 'clear' })
    if (wasKept) return
    // Done: a /clear the person types from here on is their own.
    isClearing = false
    await update($, swapTo, () => null)
    await $.prompt.submit({ text: continueFrom(handoff.path) })
  } catch (err) {
    if (wasKept) return
    const why = err instanceof Error ? err.message : String(err)
    await giveUp($, `Handoff written, but the fresh session did not start (${why}). Run /clear, then say "continue".`)
  } finally {
    isClearing = false
  }
}

async function observe($: Host, n: number): Promise<void> {
  const before = await read($, tier)
  const now = tierFor(n)
  await update($, tokens, () => n)
  await update($, tier, () => now)

  if (RANK[now] < RANK[before]) {
    // Compacted or handed off: re-arm so the next crossing warns again.
    await update($, dismissed, () => null)
    await update($, pendingNote, () => null)
    await update($, handoffReady, () => false)
  } else if (RANK[now] > RANK[before]) {
    $.ui.toast(`Context passed ${short(now === 'red' ? RED_AT : YELLOW_AT)}: ${now} zone`)
    await update($, pendingNote, () => noteFor(now, n))
  }
  await observeAuto($, n)
}

async function contextReport($: Host): Promise<string> {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const n = context.tokens
  if (n === undefined) return 'No context size measured yet: it shows after Claude first answers.'

  const pct = context.percent ?? Math.round((n / context.window) * 100)
  const lines = [
    `Context: ${short(n)} of ${short(context.window)} (${pct}%), ${tierFor(n)} zone, ${distance(n)}.`,
  ]
  const line = await autoLine($)
  if (line) lines.push(`Auto handoff at ${AUTO_AT}% (${short(line.at)} of ${short(line.window)}).`)

  const used = (context.breakdown?.categories ?? [])
    .filter(c => c.kind === 'used' && c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
  if (used.length === 0) {
    lines.push('No breakdown by category is available right now.')
    return lines.join('\n')
  }

  lines.push('What is using it, largest first:')
  const shown = used.slice(0, 6)
  const width = Math.max(...shown.map(c => c.name.length))
  for (const c of shown) lines.push(`  ${c.name.padEnd(width)}  ${short(c.tokens).padStart(5)}`)
  // `kind` cannot tell the conversation from fixed setup, so this leans on /context's
  // row name: everything used but Messages is loaded before the first prompt.
  if (!/^messages$/i.test(used[0].name)) {
    lines.push(`${used[0].name} is the biggest, and it is loaded before you type anything.`)
  }
  return lines.join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await refreshSharedThresholds($)
    // A `claude -p` run would stop its task to write a handoff that nobody continues.
    if (e.isInteractive === false || (await isCoordinating($, e.cwd))) AUTO_AT = null
    await $.command.register({
      name: 'context-coach',
      description: 'Show what is using the context window',
    })
    return next(e)
  })

  on('command.run', { command: 'context-coach' }, async $ => ({ text: await contextReport($) }))

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    const n = e.context.tokens
    if (e.changed.includes('context') && n !== undefined) await observe($, n)
    return result
  })

  // session.measure only fires when a turn ends, so a long turn would leave the band
  // showing the previous turn's figure. Each main-thread model call reports its own size.
  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    // Claude had already ended its turn, and something (a Stop hook, a message) sent it back.
    if (isMain && (await read($, swapTo))?.isTurnOver) await dropSwap($)
    const result = yield* next(e)
    if (isMain && result.toolUses.length === 0) {
      await update($, swapTo, now => now && { ...now, isTurnOver: true })
    }
    const u = result.usage
    if (isMain && u) {
      const n = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
      const prev = await read($, tokens)
      // This step's growth is mostly the previous step's tool results coming back.
      const blamed = await read($, lastTools)
      if (prev > 0 && n - prev >= BIG_GRAB_AT) {
        const who = blamed.length > 0 ? ` (${blamed.join(', ')})` : ''
        $.ui.toast(`That step added ~${short(n - prev)} tokens${who} — a subagent would keep output like that out of this session.`)
      }
      await update($, lastTools, () => [...new Set(result.toolUses.map(t => t.name))].slice(0, 2))
      await observe($, n)
    }
    return result
  })

  // /handoff writes its document with the Write tool to the path handoff-path.sh prints.
  // Only a write that went through counts; a denied or failed one leaves nothing to pick up.
  on('tool.call', { tool: ['Write', 'Edit'] }, async ($, e, next) => {
    const result = await next(e)
    // A staged write is held for the person to review: the file has not changed.
    const isWritten = result.deny === undefined && result.isError !== true && !result.result?.staged
    if (HANDOFF_FILE.test(e.file_path) && isWritten) {
      await update($, handoffReady, () => true)
      if (e.agentId === undefined && (await read($, auto)) === 'asked') {
        const mtimeMs = await writtenAt($, e.file_path)
        if (mtimeMs === null) {
          await giveUp($, 'This conversation was not cleared: its handoff file cannot be read. Run /clear, then say "continue".')
        } else {
          await update($, swapTo, () => ({ path: e.file_path, mtimeMs, isTurnOver: false }))
        }
      }
      // Pressing Hand off folded the band; bring it back to say what to do next.
      await update($, dismissed, () => null)
    }
    return result
  })

  // The request asks for the handoff last, so any other call after it is work it does not cover.
  on('tool.call', async ($, e, next) => {
    if (AUTO_AT === null || e.agentId !== undefined) return next(e)
    const input = e as { tool: string; role?: unknown; file_path?: unknown }
    // Reading the handoff back or correcting it is still the handoff.
    if (input.file_path !== (await read($, swapTo))?.path) await dropSwap($)
    const result = await next(e)
    if (/__inbox_register$/.test(input.tool) && COORDINATING.has(String(input.role)) && result.deny === undefined) {
      AUTO_AT = null
      await update($, auto, () => 'off')
    }
    return result
  })

  // Idle means no turn and no background agent is running, so nothing is cut off by the swap.
  on('session.state', { status: 'idle' }, async ($, e, next) => {
    const handoff = await read($, swapTo)
    if (handoff !== null) {
      void takeOver($, handoff)
    } else if ((await read($, auto)) === 'asked') {
      // The turn ended with no handoff: ask again on the next one.
      await update($, auto, () => 'armed')
    }
    return next(e)
  })

  // Esc during a handoff calls it off until the context shrinks.
  on('session.stop', async ($, e, next) => {
    isCalledOff = true
    await update($, auto, now => (now === 'asking' || now === 'asked' ? 'off' : now))
    await update($, swapTo, () => null)
    return next(e)
  })

  // /clear waits in the queue, so this is the last look: work that came meanwhile keeps the conversation.
  on('session.load', async ($, e, next) => {
    if (isClearing && isCalledOff && e.id === undefined) {
      wasKept = true
      return { skip: 'new work came in after the handoff was written' }
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // Whoever sent it: a message, a schedule or a finished job is work the handoff does not cover.
    const isOwn = e.origin.kind === 'plugin' && e.origin.name === 'context-coach'
    if (!isOwn && (await read($, swapTo)) !== null) {
      if (PERSON.has(e.origin.kind)) await update($, asks, () => 0)
      await dropSwap($)
    }
    const note = await read($, pendingNote)
    if (!note || !PERSON.has(e.origin.kind)) return next(e)
    await update($, pendingNote, () => null)
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, tier, () => 'green')
      await update($, tokens, () => 0)
      await update($, dismissed, () => null)
      await update($, pendingNote, () => null)
      await update($, lastTools, () => [])
      await update($, handoffReady, () => false)
      await update($, auto, () => 'off')
      await update($, asks, () => 0)
      await update($, swapTo, () => null)
      startedBySwap = isClearing
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const now = await read($, tier)
    if (now === 'green' || (await read($, dismissed)) === now) return next(e)

    const n = await read($, tokens)
    const isReady = await read($, handoffReady)
    const isWide = e.props.bodyColumns >= 70
    const { Box, Text, Button } = $.ui.resolve(e)

    const handOff = async () => {
      const commands = await $.command.list()
      const handoff = commands.find(c => c.name === 'handoff' || c.name.endsWith(':handoff'))
      if (!handoff) {
        // Keep the band up: nothing happened, and it is the only nudge left at red.
        $.ui.toast('/handoff is not installed: run `x-harness init`')
        return
      }
      await $.command.run({ command: handoff.name })
      // The skill's own write may land before run() returns; keep its "drafted" band up.
      if (!(await read($, handoffReady))) await update($, dismissed, () => now)
    }

    const mark = now === 'red' ? '●' : '◐'
    const advice = isReady
      ? ' Handoff drafted — run /clear to continue fresh.'
      : isWide
        ? now === 'red'
          ? ' Quality drops from here. Hand off now.'
          : ' Finish this chunk, then hand off.'
        : ''
    const headline = `${mark} Context ${short(n)}: ${now} zone.${advice}`

    return (
      <Box flexDirection="row" paddingX={1} gap={1}>
        <Text color={now === 'red' ? 'red' : 'yellow'} bold>
          {headline}
        </Text>
        {!isReady && <Button key="handoff" label="Hand off" hotkey="h" variant="primary" onPress={handOff} />}
        <Button key="dismiss" label="Dismiss" hotkey="d" onPress={() => update($, dismissed, () => now)} />
      </Box>
    )
  })
}
