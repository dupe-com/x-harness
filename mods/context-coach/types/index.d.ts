export type ContextTier = 'green' | 'yellow' | 'red'

/** `off` until a reading below the line arms it; `asking` until the request reaches Claude. */
export type AutoHandoff = 'off' | 'armed' | 'asking' | 'asked'

/** The handoff written on request, and when, to tell whether another session has touched it since. */
export type WrittenHandoff = {
  path: string
  mtimeMs: number
  /** Claude has ended its turn since, so anything it does next is new work. */
  isTurnOver: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'context-coach': {
      tier: ContextTier
      tokens: number
      dismissed: ContextTier | null
      pendingNote: string | null
      lastTools: string[]
      handoffReady: boolean
      auto: AutoHandoff
      /** The handoff written on request: the swap happens at the next idle. */
      swapTo: WrittenHandoff | null
      /** Handoff requests since the context was last below the line. */
      asks: number
    }
  }
}
