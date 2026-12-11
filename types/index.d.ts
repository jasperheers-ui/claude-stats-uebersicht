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

/** Claude Codes eigene Zahlen ($.session.usage / session.measure), ohne Modell-Aufruf */
export type Live = {
  /** Kontextfenster belegt, 0–100; null vor der ersten Antwort */
  contextPercent: number | null
  contextTokens: number | null
  contextWindow: number
  /** 5-Stunden-Limit, 0–100; null ohne Abo-Werte */
  fiveHour: number | null
  fiveHourReset: string | null
  sevenDay: number | null
  sevenDayReset: string | null
  /** Prompt-Cache: Ablauf in ms (Uhr von $.clock), null wenn nichts im Cache */
  cacheExpiresAt: number | null
  cacheWarm: boolean
}

export type MasterStatus = 'idle' | 'working' | 'error'

declare module 'claude-code' {
  interface PluginState {
    'stats-uebersicht': {
      stats: Shaped<Stats | null>
      status: Status
      error: string
      isExpanded: boolean
      live: Shaped<Live | null>
      now: number
      master: MasterStatus
      masterNote: string
      /** dein Entwurf vor dem Master-Prompt, für „Zurück“ */
      undoText: string
    }
  }
}
