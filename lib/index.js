/**
 * dsh-architect-consult — architect consultation for DeepSeek Harness.
 *
 * One model-facing tool (architect_consult) and one programmatic Cordis service
 * (ctx.architect) share the same implementation: a separate expert model is
 * consulted through ctx.llm, and threadId carries a multi-round discussion.
 */
import { randomUUID } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CONSULT_MODES,
  DEFAULT_MODE,
  PLUGIN_NAME,
  buildGuidanceText,
  buildUserPrompt,
  buildSystemPrompt,
  clipText,
  parseArchitectReply,
  validateThreadAccess,
} from './core.js'

export { PLUGIN_NAME } from './core.js'
export const TOOL_NAME = 'architect_consult'
export const PROMPT_SECTION = 'architect:protocol'
export const DEFAULT_EXPERT_ID = 'default'

const expertSchema = z.object({
  label: z.string(),
  provider: z.string().required(),
  model: z.string().required(),
  reasoningEffort: z.string(),
  maxTokens: z.number().step(1).min(64).max(200000),
  temperature: z.number().min(0).max(2),
  systemPrompt: z.string(),
})

/** Deployment settings. All tunables live here; no provider, model or budget is baked into call sites. */
export const Config = z.object({
  /** Expert used when architect_consult omits expert. Must be a key of experts. */
  defaultExpert: z.string().default(DEFAULT_EXPERT_ID),
  /** Named expert configurations. The initial expert is OpenCode Go GLM-5.4. */
  experts: z.dict(expertSchema).default({
    [DEFAULT_EXPERT_ID]: {
      label: 'GLM-5.4 (OpenCode Go)',
      provider: 'opencode',
      model: 'glm-5.4',
      reasoningEffort: 'high',
      maxTokens: 16000,
    },
  }),
  /** Output cap when an expert does not set maxTokens. */
  defaultMaxTokens: z.number().step(1).min(64).max(200000).default(16000),
  /** End-to-end timeout for one consultation. */
  defaultTimeoutMs: z.number().step(1).min(1000).default(180000),
  /** Per-question character cap (head + tail retained). */
  maxQuestionChars: z.number().step(1).min(100).default(8000),
  /** Per-context character cap (head + tail retained). */
  maxContextChars: z.number().step(1).min(100).default(24000),
  /** Maximum completed consultant rounds in one thread. */
  maxThreadRounds: z.number().step(1).min(1).max(50).default(4),
  /** A thread expires when idle for this long. */
  threadTtlMs: z.number().step(1).min(60000).default(86400000),
  /** In-memory thread cap; least recently used threads are evicted. */
  maxThreads: z.number().step(1).min(1).max(1000).default(64),
  /** Guidance injected into the harness system prompt so the executor knows when to consult. */
  guidance: z.object({
    enabled: z.boolean().default(true),
    order: z.number().default(2950),
  }).default({ enabled: true, order: 2950 }),
})

const EXPERT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    label: { type: 'string', required: true },
    provider: { type: 'string', required: true },
    model: { type: 'string', required: true },
    reasoningEffort: { type: 'string' },
  },
}

const ALTERNATIVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    option: { type: 'string', required: true },
    chooseWhen: { type: 'string', required: true },
    tradeoffs: { type: 'string', required: true },
  },
}

const USAGE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    inputTokens: { type: 'number', required: true },
    outputTokens: { type: 'number', required: true },
    cacheReadTokens: { type: 'number', required: true },
    cacheWriteTokens: { type: 'number', required: true },
    reasoningTokens: { type: 'number', required: true },
    totalTokens: { type: 'number' },
  },
}

const CONSULT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    threadId: { type: 'string', required: true },
    expert: { ...EXPERT_OUTPUT_SCHEMA, required: true },
    mode: { type: 'string', enum: CONSULT_MODES, required: true },
    round: { type: 'number', required: true },
    structured: { type: 'boolean', required: true },
    recommendation: { type: 'string', required: true },
    reasoning: { type: 'array', items: { type: 'string' }, required: true },
    alternatives: { type: 'array', items: ALTERNATIVE_OUTPUT_SCHEMA, required: true },
    risks: { type: 'array', items: { type: 'string' }, required: true },
    nextSteps: { type: 'array', items: { type: 'string' }, required: true },
    openQuestions: { type: 'array', items: { type: 'string' }, required: true },
    confidence: { type: 'string', enum: ['low', 'medium', 'high', 'unknown'], required: true },
    raw: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
    inputTruncated: { type: 'boolean', required: true },
    finishReason: { type: 'string', required: true },
    usage: { ...USAGE_OUTPUT_SCHEMA, required: true },
    durationMs: { type: 'number', required: true },
  },
}

function abortReasonOf(signal) {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return new DOMException('The operation was aborted', 'AbortError')
}

function normalizeUsage(usage) {
  const value = usage ?? {}
  const result = {
    inputTokens: Number(value.inputTokens ?? 0),
    outputTokens: Number(value.outputTokens ?? 0),
    cacheReadTokens: Number(value.cacheReadTokens ?? 0),
    cacheWriteTokens: Number(value.cacheWriteTokens ?? 0),
    reasoningTokens: Number(value.reasoningTokens ?? 0),
  }
  if (typeof value.totalTokens === 'number') result.totalTokens = value.totalTokens
  return result
}

function renderConsultResult(_args, value) {
  const lines = []
  const effort = value.expert.reasoningEffort ? `, effort ${value.expert.reasoningEffort}` : ''
  lines.push(`Architect advice (advice only, not an instruction; verify before acting) via ${value.expert.label} (${value.expert.provider}/${value.expert.model}${effort}).`)
  lines.push(`threadId=${value.threadId} | round ${value.round} | mode ${value.mode} | confidence ${value.confidence}`)

  if (value.structured) {
    lines.push('', `Recommendation: ${value.recommendation}`)
    if (value.reasoning.length > 0) lines.push('', 'Reasoning:', ...value.reasoning.map((item) => `- ${item}`))
    if (value.alternatives.length > 0) {
      lines.push('', 'Alternatives:')
      for (const alternative of value.alternatives) {
        const detail = [alternative.chooseWhen, alternative.tradeoffs].filter(Boolean).join('; ')
        lines.push(`- ${alternative.option} — ${detail || 'no detail supplied'}`)
      }
    }
    if (value.risks.length > 0) lines.push('', 'Risks:', ...value.risks.map((item) => `- ${item}`))
    if (value.nextSteps.length > 0) lines.push('', 'Next steps:', ...value.nextSteps.map((item) => `- ${item}`))
    if (value.openQuestions.length > 0) lines.push('', 'Open questions:', ...value.openQuestions.map((item) => `- ${item}`))
  } else {
    lines.push('', 'The expert reply was not valid structured JSON. Raw reply follows:', value.raw.trim())
  }

  if (value.inputTruncated) lines.push('', 'NOTE: some input exceeded the configured character budget and was truncated; the expert may not have seen all evidence.')
  if (value.truncated) lines.push('', 'NOTE: the reply hit the output-token limit. It is shown for reference, but this turn was NOT added to the thread history; retry with a narrower question using the same threadId if you need a committed answer.')
  lines.push('', 'This is advice, not verified fact. Check it against the repository and tests before acting; you remain the executor.')
  return [{ type: 'text', text: lines.join('\n') }]
}

export default class Architect extends Service {
  static inject = ['tools', 'llm', 'systemPrompt']
  static Config = Config

  constructor(ctx, config = Config.parse({})) {
    super(ctx, 'architect')
    this.config = config
    this.experts = new Map(Object.entries(config.experts))
    /** threadId -> { id, owner, expertId, rounds, messages, createdAt, updatedAt } */
    this.threads = new Map()
    this.validateConfig()
  }

  validateConfig() {
    if (!(this.config.defaultExpert in this.config.experts)) {
      throw new Error(`dsh-architect-consult: defaultExpert "${this.config.defaultExpert}" is not defined in experts`)
    }
    for (const [id, expert] of Object.entries(this.config.experts)) {
      if (id.trim().length === 0) throw new Error('dsh-architect-consult: expert ids must be non-empty')
      if (typeof expert.provider !== 'string' || expert.provider.trim().length === 0) {
        throw new Error(`dsh-architect-consult: expert "${id}" needs a non-empty provider`)
      }
      if (typeof expert.model !== 'string' || expert.model.trim().length === 0) {
        throw new Error(`dsh-architect-consult: expert "${id}" needs a non-empty model`)
      }
    }
    if (typeof this.config.guidance.order !== 'number' || !Number.isFinite(this.config.guidance.order)) {
      throw new Error('dsh-architect-consult: guidance.order must be a finite number')
    }
  }

  async [Service.init]() {
    // Registered here so Cordis owns cleanup when this service unloads or HMR replaces it.
    this.ctx.tools.register(defineTool({
      name: TOOL_NAME,
      description: 'Use proactively BEFORE implementing a non-trivial architecture change: a new module/package/service/public API/data model/migration, a cross-cutting or hard-to-reverse decision (multiple modules/files, long-lived contract, large refactor or rollout), a real security/concurrency/performance/data-correctness/deployment trade-off, conflicting local evidence or two failed attempts, or a user request for architecture-level analysis, design, selection or review — even if you think you could analyze it locally. On-demand consultant, not a standing teammate and not a line-by-line code reviewer. Do NOT use for installation/build/smoke checks, config or model-list checks, error wording, parser/validation details, small or single-file fixes, ordinary test failures, line-by-line code review, or facts verifiable from code/docs/tests. The expert cannot read the repository: give compact context and frame the question as Decision/Options/Impact/Why-not-local (in design mode Options may be unknown). Returns advice, not verified facts; you remain the executor.',
      parameters: {
        mode: {
          type: 'string',
          enum: CONSULT_MODES,
          description: 'advise: choose a direction for a high-impact decision; design: architecture-level design (Options may be unknown; the architect can generate them); review: adversarial review of an architecture proposal, ADR, migration plan or design document (not code review); debate: pressure-test a prior architecture decision in the same thread. Defaults to advise.',
        },
        question: { type: 'string', required: true, description: 'Architecture-level decision or question. Frame it as: Decision: ...; Options: ...; Impact: ...; Why-not-local: ... (or the same elements in your language). In design mode Options may be unknown or single — state that and ask the architect to generate/challenge alternatives. Minimum before calling: Decision/scope, Impact, and what you already checked. Do not call if you cannot state those.' },
        context: { type: 'string', description: 'Compact context: goal, relevant file paths/snippets, observed behavior, evidence and assumptions. Do not dump the whole repository.' },
        constraints: { type: 'array', items: { type: 'string' }, description: 'Hard constraints the recommendation must respect.' },
        attempted: { type: 'array', items: { type: 'string' }, description: 'What the executor already tried and what happened.' },
        threadId: { type: 'string', description: 'Only to continue the same architectural topic. Omit for a new consultation. Threads are short-lived in-memory context, not long-term project memory (lost on process restart).' },
        expert: { type: 'string', description: 'Optional expert id from the plugin configuration. Omit to use the default expert; a thread keeps its expert.' },
      },
      output: {
        schema: CONSULT_OUTPUT_SCHEMA,
        render: renderConsultResult,
      },
      execute: async (args, exec) => {
        if (exec.agent === undefined) {
          throw new HarnessError('architect_consult requires an agent-bound caller', 'ARCHITECT_MISSING_AGENT')
        }
        return this.consult({
          mode: args.mode,
          question: args.question,
          context: args.context,
          constraints: args.constraints,
          attempted: args.attempted,
          threadId: args.threadId,
          expert: args.expert,
          owner: String(exec.agent.id),
          signal: exec.signal,
        })
      },
    }))

    if (this.config.guidance.enabled) {
      this.ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: this.config.guidance.order,
        text: this.guidanceText(),
        interpolate: false,
      })
    }
  }

  guidanceText() {
    return buildGuidanceText({
      expertIds: [...this.experts.keys()],
      defaultId: this.config.defaultExpert,
    })
  }

  pruneThreads(now = Date.now()) {
    for (const [id, thread] of this.threads) {
      if (now - thread.updatedAt > this.config.threadTtlMs) this.threads.delete(id)
    }
  }

  storeThread(thread, now = Date.now()) {
    thread.updatedAt = now
    if (!this.threads.has(thread.id) && this.threads.size >= this.config.maxThreads) {
      const oldest = [...this.threads.values()].sort((a, b) => a.updatedAt - b.updatedAt)
      for (const candidate of oldest) {
        if (this.threads.size < this.config.maxThreads) break
        this.threads.delete(candidate.id)
      }
    }
    this.threads.set(thread.id, thread)
  }

  resolveExpert(id) {
    const expertId = id === undefined ? this.config.defaultExpert : id
    const expert = this.experts.get(expertId)
    if (expert === undefined) {
      throw new HarnessError(
        `Unknown architect expert "${expertId}". Configured experts: ${[...this.experts.keys()].join(', ')}.`,
        'ARCHITECT_UNKNOWN_EXPERT',
      )
    }
    return { id: expertId, expert }
  }

  expertSummary(id, expert) {
    return {
      id,
      label: typeof expert.label === 'string' && expert.label.trim() ? expert.label.trim() : expert.model,
      provider: expert.provider,
      model: expert.model,
      ...(typeof expert.reasoningEffort === 'string' ? { reasoningEffort: expert.reasoningEffort } : {}),
      maxTokens: expert.maxTokens ?? this.config.defaultMaxTokens,
      isDefault: id === this.config.defaultExpert,
    }
  }

  /** Configured experts without probing their providers. */
  listExperts() {
    return [...this.experts].map(([id, expert]) => this.expertSummary(id, expert))
  }

  /** Thread metadata only; message bodies stay private to the service. Omit owner to list all threads. */
  listThreads(owner) {
    const ownerKey = owner === undefined ? undefined : String(owner)
    return [...this.threads.values()]
      .filter((thread) => ownerKey === undefined || thread.owner === ownerKey)
      .map((thread) => ({
        threadId: thread.id,
        owner: thread.owner,
        expertId: thread.expertId,
        rounds: thread.rounds,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      }))
  }

  /** Drop one thread early. An owner that does not match the thread is rejected. */
  closeThread(threadId, owner) {
    const thread = this.threads.get(threadId)
    if (thread === undefined) return false
    if (owner !== undefined && thread.owner !== String(owner)) {
      throw new HarnessError('The architect thread belongs to another agent.', 'ARCHITECT_THREAD_FORBIDDEN')
    }
    this.threads.delete(threadId)
    return true
  }

  /**
   * Provider availability and configuration diagnostics. Does not call a paid model.
   */
  async status() {
    const providers = new Set(this.ctx.llm.listProviders().map((provider) => provider.id))
    const experts = []
    for (const [id, expert] of this.experts) {
      const summary = this.expertSummary(id, expert)
      const providerRegistered = providers.has(expert.provider)
      let modelListed = false
      let modelError
      if (providerRegistered) {
        try {
          const models = await this.ctx.llm.listModels(expert.provider)
          modelListed = models.some((model) => model.id === expert.model)
        } catch (error) {
          modelError = error instanceof Error ? error.message : String(error)
        }
      }
      experts.push({ ...summary, providerRegistered, modelListed, ...(modelError ? { modelError } : {}) })
    }
    return {
      plugin: PLUGIN_NAME,
      defaultExpert: this.config.defaultExpert,
      experts,
      activeThreads: this.threads.size,
      maxThreadRounds: this.config.maxThreadRounds,
      threadTtlMs: this.config.threadTtlMs,
    }
  }

  async callExpert(expert, system, messages, signal, timeoutMs) {
    if (signal?.aborted) throw abortReasonOf(signal)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new DOMException('Architect consultation timed out', 'TimeoutError'))
    }, timeoutMs)
    const onAbort = () => controller.abort(signal?.reason)
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })

    try {
      const options = {
        provider: expert.provider,
        model: expert.model,
        system,
        messages,
        maxTokens: expert.maxTokens ?? this.config.defaultMaxTokens,
        signal: controller.signal,
        ...(typeof expert.reasoningEffort === 'string' && expert.reasoningEffort.length > 0
          ? { reasoningEffort: expert.reasoningEffort } : {}),
        ...(typeof expert.temperature === 'number' ? { temperature: expert.temperature } : {}),
      }

      let text = ''
      let usage
      let finish
      for await (const chunk of this.ctx.llm.stream(options)) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'usage') usage = chunk.usage
        else if (chunk.type === 'finish') finish = chunk.reason
      }

      if (signal?.aborted) throw abortReasonOf(signal)
      if (timedOut) {
        throw new HarnessError(
          `Architect expert "${expert.provider}/${expert.model}" did not reply within ${timeoutMs} ms. Increase defaultTimeoutMs or narrow the question.`,
          'ARCHITECT_TIMEOUT',
        )
      }
      if (finish?.kind === 'error' || finish?.kind === 'aborted') {
        if (finish.kind === 'aborted' && signal?.aborted) throw abortReasonOf(signal)
        const failure = finish.failure
        const hint = failure.code === 'UNKNOWN_MODEL'
          ? ` The expert model must be listed in the provider's models config (for OpenCode Go add ${expert.model} to llm-pi-ai).`
          : ''
        throw new HarnessError(
          `Architect model call failed (${failure.code}): ${failure.message}.${hint}`,
          'ARCHITECT_LLM_ERROR',
        )
      }
      if (text.trim().length === 0) {
        throw new HarnessError(
          `Architect expert "${expert.provider}/${expert.model}" returned no text (finish: ${finish?.kind ?? 'unknown'}).`,
          'ARCHITECT_EMPTY_REPLY',
        )
      }
      return {
        text,
        finishReason: finish?.kind ?? 'unknown',
        truncated: finish?.kind === 'max-tokens',
        usage: normalizeUsage(usage),
      }
    } catch (error) {
      if (signal?.aborted) throw abortReasonOf(signal)
      if (timedOut) {
        throw new HarnessError(
          `Architect expert "${expert.provider}/${expert.model}" did not reply within ${timeoutMs} ms. Increase defaultTimeoutMs or narrow the question.`,
          'ARCHITECT_TIMEOUT',
        )
      }
      if (error instanceof HarnessError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new HarnessError(`Architect model call failed: ${message}`, 'ARCHITECT_LLM_ERROR')
    } finally {
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Core consultation API used by architect_consult and available to other plugins.
   * Request: { mode?, question, context?, constraints?, attempted?, threadId?, expert?, owner?, signal? }.
   */
  async consult(request = {}) {
    const signal = request.signal instanceof AbortSignal ? request.signal : undefined
    if (signal?.aborted) throw abortReasonOf(signal)

    const mode = request.mode ?? DEFAULT_MODE
    if (!CONSULT_MODES.includes(mode)) {
      throw new HarnessError(`mode must be one of: ${CONSULT_MODES.join(', ')}`, 'ARCHITECT_INVALID_REQUEST')
    }
    const rawQuestion = typeof request.question === 'string' ? request.question : ''
    const question = rawQuestion.trim()
    if (question.length === 0) {
      throw new HarnessError('question must be a non-empty string', 'ARCHITECT_INVALID_REQUEST')
    }
    const owner = request.owner === undefined ? undefined : String(request.owner)
    const now = Date.now()
    this.pruneThreads(now)

    const requestedThreadId = typeof request.threadId === 'string' ? request.threadId.trim() : undefined
    let thread
    if (requestedThreadId) {
      thread = this.threads.get(requestedThreadId)
      const access = validateThreadAccess({
        thread,
        threadId: requestedThreadId,
        owner,
        expert: request.expert,
        maxThreadRounds: this.config.maxThreadRounds,
      })
      if (!access.ok) throw new HarnessError(access.message, access.code)
    } else {
      const expertId = request.expert === undefined ? this.config.defaultExpert : String(request.expert)
      thread = {
        id: `arch-${randomUUID()}`,
        owner,
        expertId,
        rounds: 0,
        messages: [],
        createdAt: now,
        updatedAt: now,
      }
    }

    const { id: expertId, expert } = this.resolveExpert(thread.expertId)
    const providerRegistered = this.ctx.llm.listProviders().some((provider) => provider.id === expert.provider)
    if (!providerRegistered) {
      throw new HarnessError(
        `Architect expert "${expertId}" uses LLM provider "${expert.provider}", which is not registered. Add that provider to the profile's LLM configuration.`,
        'ARCHITECT_PROVIDER_UNAVAILABLE',
      )
    }

    const rawConstraints = Array.isArray(request.constraints)
      ? request.constraints.filter((item) => typeof item === 'string')
      : []
    const clippedConstraints = rawConstraints.map((item) => clipText(item, 2000))
    const constraints = clippedConstraints.map((item) => item.trim()).filter((item) => item.length > 0)
    const rawAttempted = Array.isArray(request.attempted)
      ? request.attempted.filter((item) => typeof item === 'string')
      : []
    const clippedAttempted = rawAttempted.map((item) => clipText(item, 2000))
    const attempted = clippedAttempted.map((item) => item.trim()).filter((item) => item.length > 0)
    const rawContext = typeof request.context === 'string' ? request.context : ''
    const clippedQuestion = clipText(question, this.config.maxQuestionChars)
    const clippedContext = clipText(rawContext, this.config.maxContextChars)
    const inputTruncated = clippedQuestion !== question
      || clippedContext !== rawContext
      || rawConstraints.some((item, index) => clippedConstraints[index] !== item)
      || rawAttempted.some((item, index) => clippedAttempted[index] !== item)
    const round = thread.rounds + 1
    const userText = buildUserPrompt({
      mode,
      question: clippedQuestion,
      context: clippedContext,
      constraints,
      attempted,
      round,
      maxTurns: this.config.maxThreadRounds,
    })
    const userMessage = { role: 'user', content: [{ type: 'text', text: userText }] }
    const system = buildSystemPrompt(expert)
    const startedAt = Date.now()
    const reply = await this.callExpert(expert, system, [...thread.messages, userMessage], signal, this.config.defaultTimeoutMs)

    const parsed = parseArchitectReply(reply.text)
    // A max-tokens reply is shown for reference but never committed: half a
    // JSON answer would pollute the expert's history for the next round.
    if (!reply.truncated) {
      thread.messages.push(
        userMessage,
        createAssistantMessage({
          content: [{ type: 'text', text: reply.text }],
          source: { provider: expert.provider, model: expert.model },
        }),
      )
      thread.rounds = round
    }
    this.storeThread(thread, Date.now())
    const durationMs = Date.now() - startedAt
    this.ctx.logger?.info?.(
      'architect consult: mode=%s round=%s structured=%s truncated=%s inputTruncated=%s durationMs=%s threads=%s',
      mode, round, parsed.structured, reply.truncated, inputTruncated, durationMs, this.threads.size,
    )

    return {
      threadId: thread.id,
      expert: {
        id: expertId,
        label: typeof expert.label === 'string' && expert.label.trim() ? expert.label.trim() : expert.model,
        provider: expert.provider,
        model: expert.model,
        ...(typeof expert.reasoningEffort === 'string' ? { reasoningEffort: expert.reasoningEffort } : {}),
      },
      mode,
      round,
      ...parsed,
      raw: parsed.structured ? '' : reply.text,
      truncated: reply.truncated,
      inputTruncated,
      finishReason: reply.finishReason,
      usage: reply.usage,
      durationMs,
    }
  }
}

