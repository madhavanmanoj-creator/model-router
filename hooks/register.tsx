import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type {
  RouterEffort,
  RouterMode,
  RouterPlan,
  RouterState,
  RouterTally,
  RouterTier,
} from '../types'

const PLUGIN = 'model-router'
const PANE = 'model-router'
const TITLE = 'Model router'

// Above this many context tokens a model switch would re-cache the whole
// conversation on the new model, which usually costs more than it saves, so
// only effort is routed. Caches are model-scoped.
const SWITCH_CEILING_TOKENS = 60_000

// USD per million tokens, list prices (input, output, cache read, cache write).
// An estimate for the dashboard; the engine's own /cost total is shown beside it.
type Price = { input: number; output: number; read: number; write: number }
const PRICES: ReadonlyArray<readonly [RegExp, Price]> = [
  [/fable-5-2|mythos-5-2/, { input: 8, output: 40, read: 0.2, write: 10 }],
  [/fable|mythos/, { input: 10, output: 50, read: 1, write: 12.5 }],
  [/opus-5-5/, { input: 4, output: 20, read: 0.2, write: 5 }],
  [/opus/, { input: 5, output: 25, read: 0.5, write: 6.25 }],
  [/sonnet-5/, { input: 2, output: 10, read: 0.1, write: 2.5 }],
  [/sonnet/, { input: 3, output: 15, read: 0.3, write: 3.75 }],
  [/haiku-5/, { input: 0.1, output: 0.5, read: 0.01, write: 0.125 }],
  [/haiku/, { input: 1, output: 5, read: 0.1, write: 1.25 }],
]
const UNKNOWN_PRICE: Price = { input: 5, output: 25, read: 0.5, write: 6.25 }

const ROUTES: Record<RouterTier, { model?: string; effort?: RouterEffort }> = {
  simple: { model: 'haiku', effort: 'low' },
  moderate: { model: 'sonnet', effort: 'medium' },
  hard: {},
}

// Subagent types whose work is mechanical reading or fetching.
const AGENT_MODELS: Record<string, string> = {
  Explore: 'haiku',
  'web-fetch': 'haiku',
  'claude-code-guide': 'haiku',
}

const RUBRIC = [
  'Rate how much reasoning the request below needs from a coding assistant.',
  'simple: a lookup, a one-line answer, a rename, a status check, a trivial edit, formatting.',
  'moderate: a routine change across a few files, a bug fix with a known cause, a summary, a small script.',
  'hard: design or architecture, debugging without a known cause, multi-file refactors, ambiguous requirements, anything with security or data-loss risk.',
  '',
  'Request:',
].join('\n')

const CONTINUATION = /^\s*(y|yes|ok|okay|sure|go|go ahead|proceed|continue|do it|yes,? (build|do|fix|go)[^.]*|thanks?|thank you)\W*$/i

const INITIAL: RouterState = {
  mode: 'auto',
  baselineModel: '',
  totals: {},
  recent: [],
}

const state = atom({ plugin: 'model-router', key: 'state' } as const, INITIAL, {
  shape: 'router-1',
})

const priceOf = (model: string): Price =>
  PRICES.find(([pattern]) => pattern.test(model))?.[1] ?? UNKNOWN_PRICE

const costOf = (
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number },
  price: Price,
): number =>
  (usage.input_tokens * price.input +
    usage.output_tokens * price.output +
    usage.cache_read_input_tokens * price.read +
    usage.cache_creation_input_tokens * price.write) /
  1_000_000

const emptyTally = (): RouterTally => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  turns: 0,
  usd: 0,
  baselineUsd: 0,
})

const k = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
const usd = (n: number): string => `$${n.toFixed(n >= 10 ? 1 : 2)}`
const shortModel = (id: string): string => id.replace(/^claude-/, '')
const pad = (s: string, w: number): string => (s.length >= w ? s.slice(0, w) : s + ' '.repeat(w - s.length))
const lpad = (s: string, w: number): string => (s.length >= w ? s : ' '.repeat(w - s.length) + s)

const isMode = (s: string): s is RouterMode => s === 'auto' || s === 'effort' || s === 'off'

const summarize = (st: RouterState) => {
  const rows = Object.entries(st.totals)
  const total = rows.reduce((sum, [, t]) => sum + t.usd, 0)
  const baseline = rows.reduce((sum, [, t]) => sum + t.baselineUsd, 0)
  return { rows, total, baseline, saved: baseline - total }
}

const statusLine = (st: RouterState): string => {
  const { total, saved } = summarize(st)
  const plan = st.plan
  const route = st.pin
    ? `pinned ${st.pin}`
    : st.mode === 'off'
      ? 'off'
      : plan
        ? `${plan.tier}→${plan.model ?? 'session model'}${plan.effort ? `·${plan.effort}` : ''}`
        : 'idle'
  const savings = saved > 0.005 ? ` (saved ${usd(saved)})` : ''
  return `router: ${route} | ${usd(total)} est${savings}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'router',
      description: 'Model router: status | auto | effort | off | pin <model> | unpin | pane | reset',
    })
    const [storedMode, storedPin, baselineModel] = await Promise.all([
      $.store.get('mode'),
      $.store.get('pin'),
      $.session.model(),
    ])
    await update($, state, s => ({
      ...s,
      mode: typeof storedMode === 'string' && isMode(storedMode) ? storedMode : s.mode,
      pin: typeof storedPin === 'string' && storedPin ? storedPin : undefined,
      baselineModel: s.baselineModel || baselineModel,
    }))
    void $.ui.open({ id: PANE, title: TITLE })
    $.ui.status(statusLine(await read($, state)))

    return next(e)
  })

  // 1. Decide the route when the prompt is submitted.
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    const st = await read($, state)
    if (st.mode === 'off') return next(e)

    const text = e.text.trim()
    const previous = st.plan
    let tier: RouterTier
    let reason: string

    if (CONTINUATION.test(text) && previous) {
      tier = previous.tier
      reason = 'continues the previous request'
    } else if (text.length > 2500) {
      tier = 'hard'
      reason = 'long brief'
    } else {
      const label = await $.model.classify(`${RUBRIC}\n${text.slice(0, 2000)}`, [
        'simple',
        'moderate',
        'hard',
      ])
      tier = label === 'simple' || label === 'moderate' || label === 'hard' ? label : 'hard'
      reason = label === undefined ? 'classifier gave no label, kept the session model' : 'classified'
    }

    const route = ROUTES[tier]
    let model = route.model
    if (model !== undefined) {
      const usage = await $.session.usage()
      const contextTokens = usage.context.tokens ?? 0
      if (st.mode === 'effort') {
        model = undefined
        reason += '; effort-only mode'
      } else if (contextTokens > SWITCH_CEILING_TOKENS) {
        model = undefined
        reason += `; context ${k(contextTokens)} too large to re-cache`
      }
    }

    const plan: RouterPlan = {
      tier,
      ...(model !== undefined ? { model } : {}),
      ...(route.effort !== undefined ? { effort: route.effort } : {}),
      reason,
      prompt: text.slice(0, 60).replace(/\s+/g, ' '),
      at: await $.clock.now(),
    }
    await update($, state, s => ({ ...s, plan }))
    $.ui.status(statusLine({ ...st, plan }))

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : next(e)))

  // 2. Bind the pending plan to the main loop's turn.
  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    await update($, state, s =>
      s.plan && s.plan.turnId === undefined ? { ...s, plan: { ...s.plan, turnId: e.turnId } } : s,
    )

    return next(e)
  })

  // 3. Rewrite the model and effort of every main-loop request of that turn.
  //    Every step of a turn gets the same model: a mid-turn switch forfeits the cache.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const st = await read($, state)
    if (st.mode === 'off') return yield* next(e)
    if (st.pin) return yield* next({ ...e, model: st.pin })
    const plan = st.plan
    if (!plan || plan.turnId !== e.turnId) return yield* next(e)
    const request = {
      ...e,
      ...(plan.model !== undefined ? { model: plan.model } : {}),
      ...(plan.effort !== undefined ? { effort: plan.effort } : {}),
    }

    return yield* next(request)
  })

  // 4. Route subagents: reading and fetching goes to the small model.
  on('agent.spawn', async ($, e, next) => {
    const st = await read($, state)
    if (st.mode !== 'auto' || e.model !== undefined) return next(e)
    if (e.resume || e.workflow) return next(e)
    const model = AGENT_MODELS[e.subagentType]

    return model ? next({ ...e, model }) : next(e)
  })

  // 5. Meter every turn, main and subagent, by the model that answered.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const usage = e.usage
    if (!usage) return done
    const st = await read($, state)
    const spent = costOf(usage, priceOf(usage.model))
    const baseline = costOf(usage, priceOf(st.baselineModel || usage.model))
    const tokens =
      usage.input_tokens + usage.output_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
    const now = await $.clock.now()
    const isAgent = e.agentId !== undefined
    await update($, state, s => {
      const tally = s.totals[usage.model] ?? emptyTally()
      return {
        ...s,
        totals: {
          ...s.totals,
          [usage.model]: {
            input: tally.input + usage.input_tokens,
            output: tally.output + usage.output_tokens,
            cacheRead: tally.cacheRead + usage.cache_read_input_tokens,
            cacheWrite: tally.cacheWrite + usage.cache_creation_input_tokens,
            turns: tally.turns + 1,
            usd: tally.usd + spent,
            baselineUsd: tally.baselineUsd + baseline,
          },
        },
        recent: [
          ...s.recent,
          {
            turnId: e.turnId,
            ...(!isAgent && s.plan ? { tier: s.plan.tier } : {}),
            model: usage.model,
            tokens,
            usd: spent,
            isAgent,
            at: now,
          },
        ].slice(-40),
      }
    })
    $.ui.status(statusLine(await read($, state)))

    return done
  })

  // 6. /router command.
  on('command.run', { command: 'router' }, async ($, e) => {
    const [verb = 'status', ...rest] = e.args.trim().split(/\s+/)
    const arg = rest.join(' ')
    if (isMode(verb)) {
      await $.store.set('mode', verb)
      await update($, state, s => ({ ...s, mode: verb }))
      $.ui.status(statusLine(await read($, state)))
      return { text: `Model router mode: ${verb}.` }
    }
    if (verb === 'pin' && arg) {
      await $.store.set('pin', arg)
      await update($, state, s => ({ ...s, pin: arg }))
      $.ui.status(statusLine(await read($, state)))
      return { text: `Main loop pinned to ${arg}. /router unpin to release.` }
    }
    if (verb === 'unpin') {
      await $.store.set('pin', '')
      await update($, state, s => ({ ...s, pin: undefined }))
      $.ui.status(statusLine(await read($, state)))
      return { text: 'Pin released; routing resumes.' }
    }
    if (verb === 'pane') {
      await $.ui.open({ id: PANE, title: TITLE })
      return { text: 'Model router pane opened.' }
    }
    if (verb === 'reset') {
      await update($, state, s => ({ ...s, totals: {}, recent: [] }))
      $.ui.status(statusLine(await read($, state)))
      return { text: 'Token tallies reset.' }
    }
    const st = await read($, state)
    const { rows, total, baseline, saved } = summarize(st)
    const lines = [
      `mode ${st.mode}${st.pin ? `, pinned ${st.pin}` : ''}; baseline ${st.baselineModel || 'unknown'}`,
      st.plan ? `last route: ${st.plan.tier} → ${st.plan.model ?? 'session model'}${st.plan.effort ? ` @ ${st.plan.effort}` : ''} (${st.plan.reason})` : 'no turn routed yet',
      ...rows.map(([model, t]) => `${shortModel(model)}: ${t.turns} turns, ${k(t.input + t.cacheRead + t.cacheWrite)} in, ${k(t.output)} out, ${usd(t.usd)}`),
      `estimated ${usd(total)}; all on baseline ${usd(baseline)}; saved ${usd(saved)}`,
      'usage: /router auto | effort | off | pin <model> | unpin | pane | reset',
    ]
    return { text: lines.join('\n') }
  })

  // 7. The pane.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const st = await read($, state)
    const session = await $.session.usage()
    const { rows, total, baseline, saved } = summarize(st)
    const width = Math.max(44, e.props.bodyColumns)
    const isWidget = e.props.placement === 'widget'
    const plan = st.plan
    const route = st.pin
      ? `pinned to ${st.pin}`
      : st.mode === 'off'
        ? 'routing off'
        : plan
          ? `${plan.tier} → ${plan.model ?? 'session model'}${plan.effort ? ` @ ${plan.effort}` : ''}`
          : 'waiting for the first prompt'
    const contextLine = `${k(session.context.tokens ?? 0)} / ${k(session.context.window)} context`
    const engineCost = session.cost ? ` · engine /cost ${usd(session.cost.usd)}` : ''

    if (isWidget) {
      return (
        <Box flexDirection="column">
          <Text>{route}</Text>
          <Text dimColor>
            {usd(total)} est{saved > 0.005 ? `, saved ${usd(saved)}` : ''}
          </Text>
        </Box>
      )
    }

    const nameW = Math.max(14, width - 36)
    const header = `${pad('model', nameW)}${lpad('turns', 6)}${lpad('in', 8)}${lpad('out', 8)}${lpad('cache', 8)}${lpad('$est', 6)}`
    const room = Math.max(3, (e.viewport?.rows ?? 30) - 12 - rows.length)

    return (
      <Box flexDirection="column">
        <Text weight="bold">
          {TITLE} · mode {st.mode}
          {st.pin ? ` · pinned ${st.pin}` : ''}
        </Text>
        <Text dimColor>baseline {shortModel(st.baselineModel || 'unknown')} · {contextLine}{engineCost}</Text>
        <Text> </Text>
        <Text>this turn: {route}</Text>
        {plan && <Text dimColor>  {plan.reason} · "{plan.prompt}"</Text>}
        <Text> </Text>
        <Text dimColor>{header}</Text>
        {rows.length === 0 && <Text dimColor>no completed turns yet</Text>}
        {rows
          .sort(([, a], [, b]) => b.usd - a.usd)
          .map(([model, t]) => (
            <Text>
              {pad(shortModel(model), nameW)}
              {lpad(String(t.turns), 6)}
              {lpad(k(t.input), 8)}
              {lpad(k(t.output), 8)}
              {lpad(k(t.cacheRead + t.cacheWrite), 8)}
              {lpad(usd(t.usd), 6)}
            </Text>
          ))}
        <Text>
          {pad('total', nameW + 30)}
          {lpad(usd(total), 6)}
        </Text>
        <Text dimColor>
          all on baseline {usd(baseline)} · saved {usd(saved)}
          {baseline > 0 ? ` (${Math.round((saved / baseline) * 100)}%)` : ''}
        </Text>
        <Text> </Text>
        <Text dimColor>recent turns</Text>
        {st.recent.slice(-room).reverse().map(turn => (
          <Text dimColor={turn.isAgent}>
            {pad(turn.isAgent ? 'agent' : (turn.tier ?? 'main'), 9)}
            {pad(shortModel(turn.model), nameW - 9)}
            {lpad(k(turn.tokens), 9)}
            {lpad(usd(turn.usd), 7)}
          </Text>
        ))}
      </Box>
    )
  })
}
