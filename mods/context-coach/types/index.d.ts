export type ContextTier = 'green' | 'yellow' | 'red'

declare module 'claude-code' {
  interface PluginState {
    'context-coach': {
      tier: ContextTier
      tokens: number
      dismissed: ContextTier | null
      pendingNote: string | null
      lastTools: string[]
      handoffReady: boolean
    }
  }
}
