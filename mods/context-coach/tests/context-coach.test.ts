import type { On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

const BAND = {
  plugin: 'context-coach',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120 },
} as const

function type(text: string) {
  return { text, wait: false, origin: { kind: 'composer' as const } }
}

function measure(tokens: number) {
  return {
    context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) },
    rateLimits: [],
    changed: ['context' as const],
  }
}

// Beneath the mod: the engine's empty band and its measurements, and a record of
// the toasts it raises and the notes that reach the model with a prompt.
function engine(on: On, notes: string[] = [], toasts: string[] = []) {
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return Box({ key: 'engine' })
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('prompt.submit', ($, e) => {
    notes.push(...(e.context ?? []))
    return { text: e.text, context: e.context }
  })
}

describe('context-coach', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`warns once per tier crossing and re-arms after the context shrinks (${surface})`, async ($, on) => {
      const notes: string[] = []
      const toasts: string[] = []
      engine(on, notes, toasts)

      const ui = await $.ui.mount({ ...BAND, surface } as any)
      expect(await ui.find({ key: 'handoff' })).toBeUndefined()

      // Green: nothing shown, nothing said.
      await $.session.measure(measure(120_000))
      await $.prompt.submit(type('next step'))
      expect(await ui.find({ key: 'handoff' })).toBeUndefined()
      expect(notes).toEqual([])

      // Crossing into yellow: toast and band now, the note with the next typed prompt, once.
      await $.session.measure(measure(224_000))
      expect(toasts).toEqual(['Context passed 200K: yellow zone'])
      expect(await ui.find({ type: 'Text', text: /Context 224K: yellow zone/ })).toBeDefined()
      expect(notes).toEqual([])
      await $.prompt.submit(type('keep going'))
      expect(notes).toHaveLength(1)
      expect(notes[0]).toMatch(/~224K tokens, the team's yellow tier/)
      await $.prompt.submit(type('and again'))
      expect(notes).toHaveLength(1)

      // Still yellow: no second warning. Dismiss hides the band.
      await $.session.measure(measure(240_000))
      expect(toasts).toHaveLength(1)
      expect(await ui.find({ type: 'Text', text: /Context 240K/ })).toBeDefined()
      await ui.press({ key: 'dismiss' })
      expect(await ui.find({ key: 'handoff' })).toBeUndefined()

      // Escalating to red brings the band back despite the dismissal.
      await $.session.measure(measure(326_000))
      expect(toasts).toEqual(['Context passed 200K: yellow zone', 'Context passed 300K: red zone'])
      expect(await ui.find({ type: 'Text', text: /Context 326K: red zone/ })).toBeDefined()
      await $.prompt.submit(type('one more'))
      expect(notes[1]).toMatch(/red tier .*Finish what this message asks, then run \/handoff/)
      expect(notes[1]).toMatch(/Do not run \/clear/)

      // Compacted or handed off: quiet again, and re-armed for the next crossing.
      await $.session.measure(measure(60_000))
      expect(await ui.find({ key: 'handoff' })).toBeUndefined()
      await $.session.measure(measure(210_000))
      expect(await ui.find({ key: 'handoff' })).toBeDefined()
      expect(toasts).toHaveLength(3)
      await ui.unmount()
    })
  }

  test('keeps the note for a prompt the person sends, not a background one', async ($, on) => {
    const notes: string[] = []
    engine(on, notes)
    await $.session.measure(measure(340_000))
    await $.prompt.submit({ text: 'task done', wait: false, origin: { kind: 'task-notification' } } as any)
    expect(notes).toEqual([])
    await $.prompt.submit(type('what next?'))
    expect(notes).toHaveLength(1)
  })

  test('Hand off runs /handoff and folds the band away', async ($, on) => {
    const ran: string[] = []
    engine(on)
    on('command.list', () => ({ value: [{ name: 'handoff', description: 'Hand off', source: 'skills' }] }) as any)
    on('command.run', ($, e) => {
      ran.push(e.command)
      return { text: '' } as any
    })
    await $.session.measure(measure(340_000))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
    await ui.press({ key: 'handoff' })
    expect(ran).toEqual(['handoff'])
    expect(await ui.find({ key: 'handoff' })).toBeUndefined()
    await ui.unmount()
  })

  test('Hand off says how to install /handoff when it is missing', async ($, on) => {
    const toasts: string[] = []
    engine(on, [], toasts)
    on('command.list', () => ({ value: [] }))
    await $.session.measure(measure(340_000))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
    await ui.press({ key: 'handoff' })
    expect(toasts.at(-1)).toMatch(/x-harness init/)
    expect(await ui.find({ key: 'handoff' })).toBeDefined()
    await ui.unmount()
  })

  test('a jump straight from green to red warns once, as red', async ($, on) => {
    const notes: string[] = []
    const toasts: string[] = []
    engine(on, notes, toasts)
    await $.session.measure(measure(80_000))
    await $.session.measure(measure(360_000))
    expect(toasts).toEqual(['Context passed 300K: red zone'])
    await $.prompt.submit(type('go on'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/red tier/)
  })

  test('a /clear resets it', async ($, on) => {
    engine(on)
    on('session.end', ($, e) => ({ sessionId: e.sessionId }))
    await $.session.measure(measure(340_000))
    await $.session.end({ reason: 'clear', sessionId: 's', resume: {} } as any)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
    expect(await ui.find({ key: 'handoff' })).toBeUndefined()
    await ui.unmount()
  })

  test('gives the band back while a survey holds it', async ($, on) => {
    engine(on)
    await $.session.measure(measure(340_000))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, hasSurvey: true } } as any)
    expect(await ui.find({ key: 'handoff' })).toBeUndefined()
    await ui.unmount()
  })

  test('shortens the line in a narrow band', async ($, on) => {
    engine(on)
    await $.session.measure(measure(340_000))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, bodyColumns: 50 } } as any)
    expect(await ui.find({ type: 'Text', text: /Hand off now/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /red zone/ })).toBeDefined()
    await ui.unmount()
  })

  test('keeps the band current between turns, from main-thread model calls only', async ($, on) => {
    const toasts: string[] = []
    engine(on, [], toasts)
    let size = 0
    on('turn.step', async function* ($, e) {
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [],
        stopReason: 'tool_use',
        usage: { input_tokens: 1_000, output_tokens: 1_000, cache_read_input_tokens: size - 3_000, cache_creation_input_tokens: 1_000, model: 'm' },
      } as any
    })
    // turn.step streams: draining the stream runs the step to its result.
    const step = async (agentId?: string) => {
      for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, agentId } as any) as any) {
      }
    }

    await $.session.measure(measure(210_000))
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
    expect(await ui.find({ type: 'Text', text: /Context 210K/ })).toBeDefined()

    size = 250_000
    await step()
    expect(await ui.find({ type: 'Text', text: /Context 250K: yellow zone/ })).toBeDefined()

    // A subagent's calls measure its own window, not this session's.
    size = 900_000
    await step('sub-1')
    expect(await ui.find({ type: 'Text', text: /Context 250K/ })).toBeDefined()

    size = 310_000
    await step()
    expect(await ui.find({ type: 'Text', text: /Context 310K: red zone/ })).toBeDefined()
    // These steps are big enough to raise big-grab toasts too; those have their own tests.
    expect(toasts.filter(t => t.startsWith('Context passed'))).toEqual([
      'Context passed 200K: yellow zone',
      'Context passed 300K: red zone',
    ])
    await ui.unmount()
  })

  describe('/context-coach', () => {
    function usage(tokens: number | undefined, categories?: { name: string; tokens: number; kind: string }[]) {
      const context: any = { tokens, window: 1_000_000, percent: tokens === undefined ? undefined : Math.round(tokens / 10_000) }
      if (categories) context.breakdown = { categories }
      return { value: { startedAt: 0, context } } as any
    }

    test('lists what uses the window, largest first, with a hint on fixed setup', async ($, on) => {
      engine(on)
      on('session.usage', () =>
        usage(230_000, [
          { name: 'Messages', tokens: 90_000, kind: 'used' },
          { name: 'System tools', tokens: 110_000, kind: 'used' },
          { name: 'Memory files', tokens: 30_000, kind: 'used' },
          { name: 'Free space', tokens: 700_000, kind: 'free' },
          { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
        ]),
      )
      const out = await $.command.run({ command: 'context-coach' })
      const lines = (out.text ?? '').split('\n')
      expect(lines[0]).toBe('Context: 230K of 1000K (23%), yellow zone, 70K to go before the 300K red line.')
      expect(lines[2]).toMatch(/System tools\s+110K/)
      expect(lines[3]).toMatch(/Messages\s+90K/)
      expect(lines[4]).toMatch(/Memory files\s+30K/)
      expect(out.text).not.toMatch(/Free space|Autocompact/)
      expect(lines.at(-1)).toBe('System tools is the biggest, and it is loaded before you type anything.')
      expect(lines.length).toBeLessThanOrEqual(10)
    })

    test('gives no fixed-setup hint when the conversation is the biggest part', async ($, on) => {
      engine(on)
      on('session.usage', () =>
        usage(320_000, [
          { name: 'Messages', tokens: 250_000, kind: 'used' },
          { name: 'System tools', tokens: 40_000, kind: 'used' },
        ]),
      )
      const out = await $.command.run({ command: 'context-coach' })
      expect(out.text).toMatch(/red zone, 20K past the 300K red line/)
      expect(out.text).not.toMatch(/before you type anything/)
    })

    test('says so when there is no breakdown, and shows the total', async ($, on) => {
      engine(on)
      on('session.usage', () => usage(120_000))
      const out = await $.command.run({ command: 'context-coach' })
      expect(out.text).toBe(
        'Context: 120K of 1000K (12%), green zone, 80K to go before the 200K yellow line.\nNo breakdown by category is available right now.',
      )
    })

    test('says so before anything was measured', async ($, on) => {
      engine(on)
      on('session.usage', () => usage(undefined))
      const out = await $.command.run({ command: 'context-coach' })
      expect(out.text).toMatch(/No context size measured yet/)
    })
  })

  describe('big grabs', () => {
    // A main-thread step whose size and tool calls the test sets.
    function stepper($: any, on: On) {
      const next = { size: 0, tools: [] as string[] }
      on('turn.step', async function* ($, e) {
        return {
          turnId: e.turnId,
          index: e.index,
          answer: '',
          toolUses: next.tools.map(name => ({ name, input: {} })),
          stopReason: 'tool_use',
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: next.size, cache_creation_input_tokens: 0, model: 'm' },
        } as any
      })
      const step = async (size: number, tools: string[] = [], agentId?: string) => {
        next.size = size
        next.tools = tools
        for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, agentId } as any) as any) {
        }
      }
      return step
    }

    test('names the tools whose output made a step jump by 20K or more', async ($, on) => {
      const toasts: string[] = []
      engine(on, [], toasts)
      const step = stepper($, on)

      // The first measurement has no baseline, however big.
      await step(80_000, ['Read', 'Bash', 'Read', 'Grep'])
      expect(toasts).toEqual([])

      await step(105_000, ['Glob'])
      expect(toasts).toEqual([
        'That step added ~25K tokens (Read, Bash) — a subagent would keep output like that out of this session.',
      ])

      // +5K: no toast.
      await step(110_000)
      expect(toasts).toHaveLength(1)

      // A drop (compaction) is not a grab, and the step after it with no tools named leaves the parenthetical out.
      await step(40_000)
      expect(toasts).toHaveLength(1)
      await step(70_000)
      expect(toasts.at(-1)).toBe('That step added ~30K tokens — a subagent would keep output like that out of this session.')
    })

    test('ignores subagent steps, and session.measure moves the baseline', async ($, on) => {
      const toasts: string[] = []
      engine(on, [], toasts)
      const step = stepper($, on)

      await step(50_000, ['Agent'])
      await step(400_000, ['Read'], 'sub-1')
      expect(toasts).toEqual([])

      await $.session.measure(measure(95_000))
      await step(100_000)
      expect(toasts).toEqual([])
    })
  })

  describe('handoff at red', () => {
    function writes(on: On, outcome: 'ok' | 'error' | 'deny' = 'ok') {
      on('tool.call', () =>
        (outcome === 'deny' ? { deny: 'nope' } : { result: {}, isError: outcome === 'error' ? true : undefined }) as any,
      )
    }
    const HANDOFF = '/Users/x/.claude/handoffs/-Users-x-wt.abc123def456/latest.md'

    test('after Hand off, the written handoff brings the band back pointing at /clear', async ($, on) => {
      engine(on)
      writes(on)
      on('command.list', () => ({ value: [{ name: 'handoff', description: 'Hand off', source: 'skills' }] }) as any)
      on('command.run', () => ({ text: '' }) as any)
      await $.session.measure(measure(312_000))
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)

      await ui.press({ key: 'handoff' })
      expect(await ui.find({ key: 'dismiss' })).toBeUndefined()

      // Other writes, under handoffs or not, are not the handoff document.
      await $.tool.call({ tool: 'Write', file_path: '/repo/notes.md', content: 'x' } as any)
      await $.tool.call({ tool: 'Write', file_path: '/Users/x/.claude/handoffs/-w.abc/archive-1.md', content: 'x' } as any)
      expect(await ui.find({ key: 'dismiss' })).toBeUndefined()

      await $.tool.call({ tool: 'Write', file_path: HANDOFF, content: '# Work' } as any)
      expect(
        await ui.find({ type: 'Text', text: /● Context 312K: red zone\. Handoff drafted — run \/clear to continue fresh\./ }),
      ).toBeDefined()
      expect(await ui.find({ key: 'handoff' })).toBeUndefined()
      expect(await ui.find({ key: 'dismiss' })).toBeDefined()

      await ui.press({ key: 'dismiss' })
      expect(await ui.find({ key: 'dismiss' })).toBeUndefined()
      await ui.unmount()
    })

    test('a handoff written while Hand off is still running keeps the drafted band', async ($, on) => {
      engine(on)
      writes(on)
      on('command.list', () => ({ value: [{ name: 'handoff', description: 'Hand off', source: 'skills' }] }) as any)
      // /handoff is still running when its Write lands: run() resolves only afterwards.
      let finish: (() => void) | undefined
      on('command.run', () => new Promise(resolve => (finish = () => resolve({ text: '' }))) as any)
      await $.session.measure(measure(312_000))
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
      const pressed = ui.press({ key: 'handoff' })
      for (let i = 0; i < 100 && !finish; i++) await new Promise(r => setTimeout(r, 1))
      await $.tool.call({ tool: 'Write', file_path: HANDOFF, content: '# Work' } as any)
      finish?.()
      await pressed
      expect(await ui.find({ type: 'Text', text: /Handoff drafted/ })).toBeDefined()
      await ui.unmount()
    })

    test('a handoff under a custom CLAUDE_HANDOFF_DIR root is recognized', async ($, on) => {
      engine(on)
      writes(on)
      await $.session.measure(measure(312_000))
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
      await $.tool.call({ tool: 'Write', file_path: '/var/team/context/-Users-x-wt.0123456789ab/latest.md', content: 'x' } as any)
      expect(await ui.find({ type: 'Text', text: /Handoff drafted/ })).toBeDefined()
      await ui.unmount()
    })

    for (const outcome of ['error', 'deny'] as const) {
      test(`a write that ends in ${outcome} does not count`, async ($, on) => {
        engine(on)
        writes(on, outcome)
        await $.session.measure(measure(312_000))
        const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
        await $.tool.call({ tool: 'Write', file_path: HANDOFF, content: '# Work' } as any)
        expect(await ui.find({ key: 'handoff' })).toBeDefined()
        expect(await ui.find({ type: 'Text', text: /Handoff drafted/ })).toBeUndefined()
        await ui.unmount()
      })
    }

    test('resets when the context drops or the session is cleared', async ($, on) => {
      engine(on)
      writes(on)
      on('session.end', ($, e) => ({ sessionId: e.sessionId }))
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)

      await $.session.measure(measure(312_000))
      await $.tool.call({ tool: 'Write', file_path: HANDOFF, content: '# Work' } as any)
      expect(await ui.find({ type: 'Text', text: /Handoff drafted/ })).toBeDefined()
      await $.session.measure(measure(50_000))
      await $.session.measure(measure(305_000))
      expect(await ui.find({ type: 'Text', text: /Handoff drafted/ })).toBeUndefined()
      expect(await ui.find({ key: 'handoff' })).toBeDefined()

      await $.tool.call({ tool: 'Write', file_path: HANDOFF, content: '# Work' } as any)
      await $.session.end({ reason: 'clear', sessionId: 's', resume: {} } as any)
      await $.session.measure(measure(305_000))
      expect(await ui.find({ type: 'Text', text: /Handoff drafted/ })).toBeUndefined()
      expect(await ui.find({ key: 'handoff' })).toBeDefined()
      await ui.unmount()
    })
  })

  describe('auto handoff', () => {
    const FILE = '/Users/x/.agents/handoffs/-Users-x-wt.abc123def456/latest.md'
    const SWAPPED = 'swapped'
    const write = { tool: 'Write', file_path: FILE, content: '# Work' } as any
    // The mod does not wait for its own prompt or /clear, so let them land before looking.
    const settle = () => new Promise<void>(r => setTimeout(r, 5))
    const idle = async ($: any) => {
      await settle()
      await $.session.state({ status: 'idle' })
      await settle()
    }

    // A session with auto handoff at `percent` of a 400K compaction window (the model's own is 1M).
    async function session($: any, on: On, percent: string | undefined, sent: any[], ran: string[], opts: Partial<World> = {}) {
      const toasts: string[] = []
      const w = Object.assign(opts, { clear: false, mtimeMs: 1_000_000, pickedUp: '', ...opts }) as World
      on('fs.stat', () => {
        if (w.mtimeMs === null) throw new Error('fs.stat failed: ENOENT')
        return { value: { kind: 'file', size: 6, mtimeMs: w.mtimeMs, isLink: false } } as any
      })
      on('fs.read', ($, e) => {
        if (e.path.endsWith('/.picked-up') && w.pickedUp) return { value: w.pickedUp } as any
        throw new Error('fs.read failed: ENOENT')
      })
      // Only the engine may answer with an id, so this skip stands for a swap that went ahead.
      on('session.load', () => ({ skip: SWAPPED }))
      on('ui.toast', ($, e) => {
        toasts.push(e.text)
        return { value: undefined }
      })
      on('session.measure', ($, e) => ({ changed: e.changed }))
      on('session.state', ($, e) => ({ status: e.status }) as any)
      on('session.stop', () => ({ isTurnRunning: true }) as any)
      on('session.end', ($, e) => ({ sessionId: e.sessionId }) as any)
      on('session.start', ($, e) => ({ cwd: e.cwd }) as any)
      on('command.register', () => ({ value: undefined }) as any)
      on('tool.call', () => ({ result: { staged: w.staged } }) as any)
      on('env.get', ($, e) => {
        const name = (e as any).name ?? (e as any).key
        if (name === 'X_HARNESS_ROLE') return { value: w.role } as any
        return { value: name === 'X_HARNESS_CONTEXT_AUTO_HANDOFF' ? percent : undefined } as any
      })
      on('session.usage', () => ({
        value: { context: { tokens: 1, window: 1_000_000, breakdown: { rawMaxTokens: 400_000, categories: [] } } },
      }) as any)
      on('prompt.submit', ($, e) => {
        const entered = { text: e.text, context: e.context }
        if (e.origin.kind !== 'plugin') return entered
        sent.push(e.text)
        return w.entering ? w.entering.then(() => entered) : entered
      })
      on('command.run', async (_, e) => {
        if (w.clear) throw new Error('a dialog is open')
        await w.whileQueued?.()
        const swapped = await $.session.load({})
        if (swapped.skip !== SWAPPED) {
          if (w.rejectsSkip) throw new Error(swapped.skip)
          return { text: swapped.skip } as any
        }
        ran.push(e.command)
        await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as any)
        return { text: '' } as any
      })
      await $.session.start({ cwd: w.cwd ?? '/tmp', isInteractive: w.isInteractive ?? true, surface: 'terminal' } as any)
      return toasts
    }

    /** What the engine beneath the mod answers; a test changes it as it goes. */
    type World = {
      clear: boolean
      mtimeMs: number | null
      pickedUp: string
      staged?: boolean
      role?: string
      cwd?: string
      isInteractive?: boolean
      entering?: Promise<void>
      whileQueued?: () => Promise<unknown>
      rejectsSkip?: boolean
    }

    const from = (kind: string) => ({ text: 'news', wait: false, origin: { kind } }) as any

    // Past the line, with the request in and the handoff written.
    async function written($: any) {
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await settle()
      await $.tool.call(write)
    }

    test('asks once past the line, then clears and continues from the handoff', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      await session($, on, '68', sent, ran)

      await $.session.measure(measure(271_000))
      expect(sent).toEqual([])
      await $.session.measure(measure(273_000))
      await $.session.measure(measure(280_000))
      expect(sent.length).toBe(1)
      expect(sent[0]).toMatch(/used 68% of its context window.*run \/handoff/)

      await $.tool.call(write)
      expect(ran).toEqual([])
      await idle($)
      expect(ran).toEqual(['clear'])
      expect(sent.length).toBe(2)
      expect(sent[1]).toContain(FILE)

      await idle($)
      expect(ran).toEqual(['clear'])
    })

    test('stays off when it is not set, and a handoff written by hand never clears', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      await session($, on, undefined, sent, ran)
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(390_000))
      await $.tool.call(write)
      await idle($)
      expect(sent).toEqual([])
      expect(ran).toEqual([])
    })

    test('a session that starts above the line is left alone, so two cannot swap forever', async ($, on) => {
      const sent: string[] = []
      await session($, on, '68', sent, [])
      await $.session.measure(measure(300_000))
      await $.session.measure(measure(310_000))
      expect(sent).toEqual([])
    })

    test('asks again when the turn ended without a handoff', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      await session($, on, '68', sent, ran)
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await idle($)
      expect(ran).toEqual([])
      await $.session.measure(measure(285_000))
      await settle()
      expect(sent.length).toBe(2)
    })

    test('Esc calls it off until the context shrinks', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      await session($, on, '68', sent, ran)
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await settle()
      await $.tool.call(write)
      await $.session.stop({ source: 'person' } as any)
      await idle($)
      await $.session.measure(measure(290_000))
      expect(ran).toEqual([])
      expect(sent.length).toBe(1)

      await $.session.measure(measure(50_000))
      await $.session.measure(measure(280_000))
      await settle()
      expect(sent.length).toBe(2)
    })

    test('a prompt typed after the handoff was written gets a new handoff, not a swap', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      await session($, on, '68', sent, ran)
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await settle()
      await $.tool.call(write)
      await $.prompt.submit(type('one more thing'))
      await idle($)
      expect(ran).toEqual([])
      await $.session.measure(measure(285_000))
      await settle()
      expect(sent.length).toBe(2)
    })

    test('says why when the fresh session does not start', async ($, on) => {
      const sent: string[] = []
      const toasts = await session($, on, '68', sent, [], { clear: true })
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await settle()
      await $.tool.call(write)
      await idle($)
      expect(sent.length).toBe(1)
      expect(toasts[toasts.length - 1]).toMatch(/did not start.*Run \/clear/)
    })

    for (const kind of ['peer', 'task-notification', 'scheduled-trigger']) {
      test(`a ${kind} prompt after the handoff was written stops the swap`, async ($, on) => {
        const sent: string[] = []
        const ran: string[] = []
        await session($, on, '68', sent, ran)
        await written($)
        await $.prompt.submit(from(kind))
        await idle($)
        expect(ran).toEqual([])
        await $.session.measure(measure(285_000))
        await settle()
        expect(sent.length).toBe(2)
      })
    }

    test('more work after the handoff was written stops the swap, but reading it back does not', async ($, on) => {
      const ran: string[] = []
      await session($, on, '68', [], ran)
      await written($)
      await $.tool.call({ tool: 'Bash', command: 'git push' } as any)
      await idle($)
      expect(ran).toEqual([])

      await $.session.measure(measure(281_000))
      await settle()
      await $.tool.call(write)
      await $.tool.call({ tool: 'Read', file_path: FILE } as any)
      await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' } as any)
      await idle($)
      expect(ran).toEqual(['clear'])
    })

    test('a handoff Claude corrects is still the one to continue from', async ($, on) => {
      const ran: string[] = []
      const w: Partial<World> = {}
      await session($, on, '68', [], ran, w)
      await written($)
      w.mtimeMs = 2_000_000
      await $.tool.call(write)
      w.mtimeMs = 3_000_000
      await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' } as any)
      await idle($)
      expect(ran).toEqual(['clear'])
    })

    test('a /handoff the person had started before the request entered never clears', async ($, on) => {
      const ran: string[] = []
      let enter = () => {}
      await session($, on, '68', [], ran, { entering: new Promise<void>(r => (enter = r)) })
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await $.tool.call(write)
      enter()
      await idle($)
      expect(ran).toEqual([])
    })

    test('a turn that goes on after its last reply stops the swap', async ($, on) => {
      const ran: string[] = []
      const next = { tools: [] as string[] }
      on('turn.step', async function* ($, e) {
        return {
          turnId: e.turnId,
          index: e.index,
          answer: '',
          toolUses: next.tools.map(name => ({ name, input: {} })),
          stopReason: 'end_turn',
          usage: { input_tokens: 281_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' },
        } as any
      })
      const step = async () => {
        for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 } as any) as any) {
        }
      }
      await session($, on, '68', [], ran)
      await written($)
      await step()
      // A Stop hook sent Claude back, to answer a message with no tool call.
      await step()
      await idle($)
      expect(ran).toEqual([])

      await $.session.measure(measure(281_000))
      await settle()
      await $.tool.call(write)
      await step()
      await idle($)
      expect(ran).toEqual(['clear'])
    })

    for (const rejectsSkip of [false, true]) {
      test(`work that arrives while /clear is queued keeps the conversation (${rejectsSkip ? 'rejected' : 'answered'})`, async ($, on) => {
        const sent: string[] = []
        const ran: string[] = []
        const whileQueued = () => $.prompt.submit(type('wait, one more thing'))
        const toasts = await session($, on, '68', sent, ran, { whileQueued, rejectsSkip })
        await written($)
        await idle($)
        expect(ran).toEqual([])
        expect(toasts.filter(t => /did not start/.test(t))).toEqual([])
        await $.session.measure(measure(285_000))
        await settle()
        expect(sent.length).toBe(2)
      })
    }

    test('Esc while /clear is queued keeps the conversation', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      await session($, on, '68', sent, ran, { whileQueued: () => $.session.stop({ isTurnRunning: false } as any) })
      await written($)
      await idle($)
      await $.session.measure(measure(285_000))
      await settle()
      expect(ran).toEqual([])
      expect(sent.length).toBe(1)
    })

    test('a /clear the person types while the fresh session starts goes through', async ($, on) => {
      const w: Partial<World> = {}
      await session($, on, '68', [], [], w)
      await written($)
      let enter = () => {}
      w.entering = new Promise<void>(r => (enter = r))
      await idle($)
      expect((await $.session.load({})).skip).toBe(SWAPPED)
      enter()
      await settle()
    })

    test('Esc while the request is still waiting to enter holds', async ($, on) => {
      const sent: string[] = []
      const ran: string[] = []
      let enter = () => {}
      await session($, on, '68', sent, ran, { entering: new Promise<void>(r => (enter = r)) })
      await $.session.measure(measure(100_000))
      await $.session.measure(measure(280_000))
      await $.session.stop({ isTurnRunning: true } as any)
      enter()
      await settle()
      await $.tool.call(write)
      await idle($)
      await $.session.measure(measure(290_000))
      await settle()
      expect(ran).toEqual([])
      expect(sent.length).toBe(1)
    })

    test('stops asking after three requests that led nowhere', async ($, on) => {
      const sent: string[] = []
      const toasts = await session($, on, '68', sent, [])
      await $.session.measure(measure(100_000))
      for (let i = 0; i < 8; i++) {
        await $.session.measure(measure(280_000 + i))
        await idle($)
      }
      expect(sent.length).toBe(3)
      expect(toasts.filter(t => /3 requests/.test(t)).length).toBe(1)
    })

    test('a fresh session that starts close to the line does not swap again, one with room does', async ($, on) => {
      const ran: string[] = []
      await session($, on, '68', [], ran)
      await written($)
      await idle($)
      expect(ran.length).toBe(1)

      await $.session.measure(measure(265_000))
      await $.session.measure(measure(280_000))
      await settle()
      await $.tool.call(write)
      await idle($)
      expect(ran.length).toBe(1)

      await written($)
      await idle($)
      expect(ran.length).toBe(2)
    })

    const LEFT_OUT: [string, Partial<World>][] = [
      ['a headless run', { isInteractive: false }],
      ['a coordinator', { role: 'coordinator' }],
      ['an orchestrator', { role: 'orchestrator' }],
      ['a coordinator known by its folder', { cwd: '/w/app-worktrees/branches/web-coord' }],
    ]
    for (const [who, opts] of LEFT_OUT) {
      test(`leaves ${who} alone`, async ($, on) => {
        const sent: string[] = []
        await session($, on, '68', sent, [], opts)
        await written($)
        expect(sent).toEqual([])
      })
    }

    test('a session that registers as a coordinator later is left alone from then on', async ($, on) => {
      const sent: string[] = []
      await session($, on, '68', sent, [])
      await $.session.measure(measure(100_000))
      await $.tool.call({ tool: 'mcp__x-harness__inbox_register', role: 'coordinator' } as any)
      await $.session.measure(measure(280_000))
      await settle()
      expect(sent).toEqual([])
    })

    const UNSAFE: [string, (w: Partial<World>) => void][] = [
      ['was replaced', w => void (w.mtimeMs = 2_000_000)],
      ['is gone', w => void (w.mtimeMs = null)],
      ['cannot be looked at', w => void (w.mtimeMs = 0)],
      ['was picked up by another session', w => void (w.pickedUp = '1000\n')],
    ]
    for (const [what, change] of UNSAFE) {
      test(`keeps the conversation when the handoff ${what}`, async ($, on) => {
        const ran: string[] = []
        const w: Partial<World> = {}
        const toasts = await session($, on, '68', [], ran, w)
        await written($)
        change(w)
        await idle($)
        expect(ran).toEqual([])
        expect(toasts[toasts.length - 1]).toMatch(/not cleared/)
      })
    }

    test('a write held for review, or made by a subagent, is not a handoff', async ($, on) => {
      const ran: string[] = []
      const w: Partial<World> = { staged: true }
      await session($, on, '68', [], ran, w)
      await written($)
      await idle($)
      expect(ran).toEqual([])

      w.staged = false
      await $.session.measure(measure(281_000))
      await settle()
      await $.tool.call({ ...write, agentId: 'a1' })
      await idle($)
      expect(ran).toEqual([])
    })

    test('a failed /clear does not ask for another handoff', async ($, on) => {
      const sent: string[] = []
      await session($, on, '68', sent, [], { clear: true })
      await written($)
      await idle($)
      await idle($)
      await $.session.measure(measure(290_000))
      await settle()
      expect(sent.length).toBe(1)
    })

    test('a percentage under 1 is off', async ($, on) => {
      on('command.list', () => ({ value: [] }) as any)
      await session($, on, '0.5', [], [])
      const { text } = await $.command.run({ command: 'context-coach' } as any)
      expect(text).not.toContain('Auto handoff')
    })
  })

  describe('custom shared thresholds', () => {
    test('uses X_HARNESS_CONTEXT_YELLOW and X_HARNESS_CONTEXT_RED in toasts, notes, and distance text', async ($, on) => {
      const notes: string[] = []
      const toasts: string[] = []
      engine(on, notes, toasts)
      let currentTokens = 100_000
      let envValues: Record<string, string | undefined> = {
        X_HARNESS_CONTEXT_YELLOW: '150000',
        X_HARNESS_CONTEXT_RED: '250000',
      }
      on('env.get', ($, e) => ({ value: envValues[(e as any).name ?? (e as any).key] }) as any)
      on('command.register', () => ({ value: undefined }) as any)
      on('session.start', ($, e) => ({ sessionId: e.sessionId, cwd: e.cwd }) as any)
      on('session.usage', () => ({
        value: {
          context: { tokens: currentTokens, window: 1_000_000, percent: Math.round(currentTokens / 10_000) },
        },
      }) as any)

      try {
        await $.session.start({ sessionId: 'custom-tiers', cwd: '/tmp' } as any)

        // Green zone distance references 150K yellow line
        const greenReport = await $.command.run({ command: 'context-coach' } as any)
        expect(greenReport.text).toContain('green zone, 50K to go before the 150K yellow line')

        // Crossing 150K yellow tier
        currentTokens = 160_000
        await $.session.measure(measure(160_000))
        expect(toasts).toEqual(['Context passed 150K: yellow zone'])
        await $.prompt.submit(type('check yellow'))
        expect(notes[0]).toContain('yellow tier (150K–250K)')
        const yellowReport = await $.command.run({ command: 'context-coach' } as any)
        expect(yellowReport.text).toContain('yellow zone, 90K to go before the 250K red line')

        // Crossing 250K red tier
        currentTokens = 260_000
        await $.session.measure(measure(260_000))
        expect(toasts).toEqual(['Context passed 150K: yellow zone', 'Context passed 250K: red zone'])
        await $.prompt.submit(type('check red'))
        expect(notes[1]).toContain('red tier (250K+)')
        const redReport = await $.command.run({ command: 'context-coach' } as any)
        expect(redReport.text).toContain('red zone, 10K past the 250K red line')
      } finally {
        envValues = {}
        await $.session.start({ sessionId: 'reset-tiers', cwd: '/tmp' } as any)
      }
    })
  })
})
