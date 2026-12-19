import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ARCHITECT_CONTRACT,
  CONSULT_MODES,
  MODE_GUIDANCE,
  buildGuidanceText,
  buildSystemPrompt,
  buildUserPrompt,
  clipText,
  parseArchitectReply,
  validateThreadAccess,
} from '../lib/core.js'

test('system prompt carries the strict JSON contract and optional deployment expertise', () => {
  assert.match(ARCHITECT_CONTRACT, /Return exactly one JSON object/)
  assert.match(ARCHITECT_CONTRACT, /"recommendation"/)
  assert.match(ARCHITECT_CONTRACT, /"nextSteps"/)
  assert.match(buildSystemPrompt({}), /confidence must be low, medium, or high/)
  const custom = buildSystemPrompt({ systemPrompt: 'Prefer event sourcing.' })
  assert.match(custom, /Prefer event sourcing\.$/)
  assert.equal(buildSystemPrompt({ systemPrompt: '   ' }), ARCHITECT_CONTRACT)
})

test('user prompt contains all supplied dimensions and mode guidance', () => {
  const text = buildUserPrompt({
    mode: 'review',
    question: 'Is this migration safe?',
    context: 'Current table has 2M rows.',
    constraints: ['zero downtime', 'Postgres 16'],
    attempted: ['tested an online rewrite'],
    round: 2,
    maxTurns: 4,
  })
  assert.match(text, /round 2 of 4/)
  assert.match(text, /Mode: review/)
  assert.ok(text.includes(MODE_GUIDANCE.review))
  assert.match(text, /Current table has 2M rows\./)
  assert.match(text, /- zero downtime/)
  assert.match(text, /- tested an online rewrite/)
  assert.match(text, /Return only the JSON object/)
})

test('executor guidance proactively triggers before implementation and keeps exclusions', () => {
  const text = buildGuidanceText({ expertIds: ['default', 'glm54'], defaultId: 'default' })
  assert.match(text, /Call \`architect_consult\` BEFORE implementation when ANY of these observable triggers matches/)
  assert.match(text, /A new project, feature, module, package, service, public API/)
  assert.match(text, /Options may be unknown/)
  assert.match(text, /Do NOT call for: installation\/build\/smoke verification/)
  assert.match(text, /Architect consult skipped/)
  assert.match(text, /default \(default\), glm54/)
  assert.doesNotMatch(text, /If you cannot fill them, do not call/)
})

test('parsing accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  const body = JSON.stringify({
    recommendation: 'Use an additive migration.',
    reasoning: ['The old column remains readable during rollout.'],
    alternatives: [{ option: 'Big-bang rewrite', chooseWhen: 'downtime is acceptable', tradeoffs: 'slower rollback' }],
    risks: ['dual-write drift'],
    nextSteps: ['add nullable column', 'backfill in batches'],
    openQuestions: [],
    confidence: 'high',
  })
  for (const raw of [body, `Here is the answer:\n\`\`\`json\n${body}\n\`\`\``, `I recommend the following. ${body} End.`]) {
    const parsed = parseArchitectReply(raw)
    assert.equal(parsed.structured, true)
    assert.equal(parsed.recommendation, 'Use an additive migration.')
    assert.deepEqual(parsed.nextSteps, ['add nullable column', 'backfill in batches'])
    assert.equal(parsed.confidence, 'high')
  }
})

test('parsing normalizes snake_case fields, string lists and confidence aliases', () => {
  const raw = JSON.stringify({
    verdict: 'Prefer the queue.',
    rationale: 'Retries become explicit.',
    alternatives: [{ name: 'Direct call', when: 'latency matters', cons: 'no backpressure' }],
    next_steps: 'add a retry idempotency key',
    open_questions: [],
    confidence: 'Moderate',
  })
  const parsed = parseArchitectReply(raw)
  assert.equal(parsed.structured, true)
  assert.deepEqual(parsed.reasoning, ['Retries become explicit.'])
  assert.deepEqual(parsed.alternatives, [{ option: 'Direct call', chooseWhen: 'latency matters', tradeoffs: 'no backpressure' }])
  assert.deepEqual(parsed.nextSteps, ['add a retry idempotency key'])
  assert.equal(parsed.confidence, 'medium')
})

test('invalid, prose-only or truncated non-JSON replies degrade safely to raw text', () => {
  const parsed = parseArchitectReply('I would probably use a queue because retries matter.')
  assert.equal(parsed.structured, false)
  assert.equal(parsed.recommendation, '')
  assert.equal(parsed.confidence, 'unknown')
  assert.equal(parseArchitectReply('{"recommendation": "cut off').structured, false)
  assert.equal(parseArchitectReply('{"just": "something else"}').structured, false)
})

test('clipText retains both ends and reports the exact omitted count', () => {
  const input = 'A'.repeat(1000) + 'MIDDLE' + 'Z'.repeat(1000)
  const clipped = clipText(input, 300)
  assert.ok(clipped.length <= 300)
  assert.ok(clipped.startsWith('AAA'))
  assert.ok(clipped.endsWith('ZZZ'))
  const marker = clipped.match(/truncated (\d+) characters/)
  assert.ok(marker)
  assert.equal(Number(marker[1]), input.length - 300)
  assert.equal(clipText('short', 50), 'short')
})

test('structured replies require field-level shape validation', () => {
  const validBase = { recommendation: 'Keep it small.', confidence: 'high' }
  assert.equal(parseArchitectReply(JSON.stringify(validBase)).structured, true)
  assert.deepEqual(parseArchitectReply(JSON.stringify(validBase)).reasoning, [])

  const invalidReplies = [
    { ...validBase, reasoning: ['ok', 42] },
    { ...validBase, nextSteps: [{ step: 'not a string' }] },
    { ...validBase, alternatives: [{ option: 'A' }] },
    { ...validBase, alternatives: 'A or B' },
    { ...validBase, confidence: 'maybe' },
    { recommendation: 123, confidence: 'high' },
    { recommendation: '   ', confidence: 'high' },
    { recommendation: 'Keep it small.' },
  ]
  for (const reply of invalidReplies) {
    const parsed = parseArchitectReply(JSON.stringify(reply))
    assert.equal(parsed.structured, false, JSON.stringify(reply))
    assert.equal(parsed.recommendation, '', JSON.stringify(reply))
    assert.equal(parsed.confidence, 'unknown', JSON.stringify(reply))
  }
})

test('thread access failures have stable codes and recovery guidance', () => {
  const thread = { owner: 'agent-a', expertId: 'default', rounds: 1 }
  const base = { threadId: 'arch-test', owner: 'agent-a', maxThreadRounds: 4 }
  assert.deepEqual(validateThreadAccess({ ...base, thread }), { ok: true })
  assert.deepEqual(validateThreadAccess({ ...base, thread, expert: 'default' }), { ok: true })

  const missing = validateThreadAccess({ ...base, thread: undefined })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'ARCHITECT_THREAD_NOT_FOUND')
  assert.match(missing.message, /Omit threadId/)
  assert.match(missing.message, /expired/)

  const otherOwner = validateThreadAccess({ ...base, thread, owner: 'agent-b' })
  assert.equal(otherOwner.code, 'ARCHITECT_THREAD_FORBIDDEN')

  const locked = validateThreadAccess({ ...base, thread, expert: 'gpt' })
  assert.equal(locked.code, 'ARCHITECT_EXPERT_LOCKED')

  const atLimit = validateThreadAccess({ ...base, thread: { ...thread, rounds: 4 } })
  assert.equal(atLimit.code, 'ARCHITECT_THREAD_LIMIT')
})

test('review/design guidance is scoped to architecture artifacts, not line-level code review', () => {
  assert.match(MODE_GUIDANCE.review, /architecture proposal, ADR, migration plan, or design document/i)
  assert.match(MODE_GUIDANCE.review, /Do not do line-by-line code review/i)
  assert.match(MODE_GUIDANCE.design, /architecture-level/i)
  assert.match(MODE_GUIDANCE.advise, /high-impact decision/i)
})

test('mode and guidance tables expose the four public discussion modes', () => {
  assert.deepEqual([...CONSULT_MODES], ['advise', 'design', 'review', 'debate'])
  for (const mode of CONSULT_MODES) assert.ok(MODE_GUIDANCE[mode].length > 20)
})
