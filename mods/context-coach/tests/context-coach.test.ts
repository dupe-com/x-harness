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
