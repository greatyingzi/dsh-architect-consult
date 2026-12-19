import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'

export const PLUGIN_NAME: 'dsh-architect-consult'
export const TOOL_NAME: 'architect_consult'
export const PROMPT_SECTION: 'architect:protocol'
export const DEFAULT_EXPERT_ID: 'default'

export type ConsultMode = 'advise' | 'design' | 'review' | 'debate'

export interface ArchitectExpertConfig {
  /** Display label. Falls back to the model id. */
  label?: string
  /** Registered LLM provider route, e.g. "opencode". */
  provider: string
  /** Exact model id listed by that provider, e.g. "glm-5.4". */
  model: string
  /** Provider-supported reasoning effort, e.g. "high". */
  reasoningEffort?: string
  /** Per-request output cap. Falls back to defaultMaxTokens. */
  maxTokens?: number
  /** Optional sampling temperature supported by the route. */
  temperature?: number
  /** Extra role instructions appended after the fixed JSON contract. */
  systemPrompt?: string
}

export interface ArchitectConfig {
  defaultExpert: string
  experts: Record<string, ArchitectExpertConfig>
  defaultMaxTokens: number
  defaultTimeoutMs: number
  maxQuestionChars: number
  maxContextChars: number
  maxThreadRounds: number
  threadTtlMs: number
  maxThreads: number
  guidance: {
    enabled: boolean
    order: number
  }
}

/**
 * Deployment settings. The shipped defaults select opencode/glm-5.4 with high
 * reasoning effort. The provider must list glm-5.4 in its own models config.
 */
export const Config: Schema<ArchitectConfig>

export interface ArchitectConsultRequest {
  /** Defaults to "advise". */
  mode?: ConsultMode
  question: string
  /** Compact goal, evidence, paths, snippets and assumptions. Not the whole repo. */
  context?: string
  constraints?: string[]
  attempted?: string[]
  /** Omit to start a thread; pass the returned id to continue the discussion. */
  threadId?: string
  /** Configured expert id. Omit for the default expert; a thread stays on its expert. */
  expert?: string
  /** Calling agent identity. Tool calls fill this from exec.agent.id. */
  owner?: string
  signal?: AbortSignal
}

export interface ArchitectExpertSummary {
  id: string
  label: string
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens: number
  isDefault: boolean
}

export interface ArchitectAlternative {
  option: string
  chooseWhen: string
  tradeoffs: string
}

export interface ArchitectUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens?: number
}

export interface ArchitectConsultResult {
  threadId: string
  expert: Pick<ArchitectExpertSummary, 'id' | 'label' | 'provider' | 'model' | 'reasoningEffort'>
  mode: ConsultMode
  round: number
  /** False means the reply was prose, malformed JSON or truncated before it could be parsed. */
  structured: boolean
  recommendation: string
  reasoning: string[]
  alternatives: ArchitectAlternative[]
  risks: string[]
  nextSteps: string[]
  openQuestions: string[]
  confidence: 'low' | 'medium' | 'high' | 'unknown'
  /** Raw text only when structured is false; empty when parsed successfully. */
  raw: string
  /** True when finish=max-tokens. The reply is shown but is not committed to the thread. */
  truncated: boolean
  /** True when question/context/constraints/attempted exceeded their character budgets. */
  inputTruncated: boolean
  finishReason: string
  usage: ArchitectUsage
  durationMs: number
}

export interface ArchitectThreadInfo {
  threadId: string
  owner?: string
  expertId: string
  rounds: number
  createdAt: number
  updatedAt: number
}

export interface ArchitectStatus {
  plugin: 'dsh-architect-consult'
  defaultExpert: string
  experts: Array<ArchitectExpertSummary & {
    providerRegistered: boolean
    modelListed: boolean
    modelError?: string
  }>
  activeThreads: number
  maxThreadRounds: number
  threadTtlMs: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    architect: Architect
  }
}

/**
 * Architect service. The architect_consult tool and ctx.architect.consult share
 * one implementation. Threads live in process memory, are owner-bound, expire
 * after threadTtlMs and are capped by maxThreadRounds.
 */
export default class Architect extends Service {
  static inject: string[]
  static Config: Schema<ArchitectConfig>
  constructor(ctx: Context, config?: ArchitectConfig)

  /** Core consultation. New thread when threadId is absent; follow-up when present. */
  consult(request: ArchitectConsultRequest): Promise<ArchitectConsultResult>
  listExperts(): ArchitectExpertSummary[]
  listThreads(owner?: string): ArchitectThreadInfo[]
  /** Drop one thread early. Returns false when it does not exist. */
  closeThread(threadId: string, owner?: string): boolean
  /** Provider/model configuration diagnostics without calling a paid model. */
  status(): Promise<ArchitectStatus>
}
