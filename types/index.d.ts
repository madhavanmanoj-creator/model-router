export type RouterTier = 'simple' | 'moderate' | 'hard'
export type RouterMode = 'auto' | 'effort' | 'off'
export type RouterEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type RouterPlan = {
  turnId?: string
  tier: RouterTier
  model?: string
  effort?: RouterEffort
  reason: string
  prompt: string
  at: number
}

export type RouterTally = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  turns: number
  usd: number
  baselineUsd: number
}

export type RouterTurn = {
  turnId: string
  tier?: RouterTier
  model: string
  tokens: number
  usd: number
  isAgent: boolean
  at: number
}

export type RouterState = {
  mode: RouterMode
  pin?: string
  baselineModel: string
  plan?: RouterPlan
  totals: Record<string, RouterTally>
  recent: RouterTurn[]
}

declare module 'claude-code' {
  interface PluginState {
    'model-router': { state: Shaped<RouterState> }
  }
}
