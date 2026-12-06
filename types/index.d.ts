export type ModelTokens = { model: string; tokens: number }

export type Stats = {
  /** input + output + cache read + cache write, as the app counts */
  totalTokens: number
  parts: { input: number; output: number; cacheRead: number; cacheWrite: number }
  models: ModelTokens[]
  sessions: number
  longestSessionMs: number
  activeDays: number
  spanDays: number
  currentStreak: number
  longestStreak: number
  mostActiveDay: string | null
  peakHour: number | null
  /** local date YYYY-MM-DD -> assistant messages that day */
  days: Record<string, number>
  updatedAt: number
}

export type Status = 'idle' | 'loading' | 'ready' | 'error'

declare module 'claude-code' {
  interface PluginState {
    'stats-uebersicht': {
      stats: Shaped<Stats | null>
      status: Status
      error: string
      isExpanded: boolean
    }
  }
}
