/**
 * Model surface contract tests: verify registered tools, system prompts, skills, and session inputs for the
 * orchestrator and worker roles against tool schemas, environment variables, glossary rules (`docs/001`), and size budgets.
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { latestAssignment } from '../src/core/index.ts'
import { promptParts } from '../src/app/prompts.ts'
import { RESOURCES } from '../src/app/resources.ts'
import { CUA_DENIED, ROUTER_PRESET, ROUTER_TOOLS, Sessions, WORK_TOOLS, type SessionsHost } from '../src/app/sessions.ts'
import { TICKET_STATES } from '../src/app/cards.ts'
import { Runtime } from '../src/app/runtime.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { inputMessage } from '../src/executor/dsh.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { IM_WORDS, NOTE_WORDS, checkedImText } from '../src/infra/text.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuKind, feishuTrigger } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { testMachine } from './fixtures/deployment.ts'

type Role = 'orchestrator' | 'worker'
interface Surface { where: string; owner: string; role: Role | 'both'; text: string }
interface Tool {
  name: string; description: string; parameters: unknown
  execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown>
}
type Section = (context: { signal?: AbortSignal }) => string
interface Skill { name: string; description: string; content: string }

/**
 * Maximum combined character count of system prompt and tool definitions per role (~5% above baseline).
 * The orchestrator limit also carries the optional worker_kind choice on both accept tools and dispatch.
 * Only the prompt and the application tools this package registers are measured; the host preset's own tools (such as the
 * router's read/read_image or a worker's shell) are outside this number and are verified from a real request header.
 * Lower this limit when shrinking model-facing text; raise it only intentionally.
 */
// worker +1_500 (2026-12-20): the worker's local todo_write tool (host rc.4 dsh-tool-todo never registers in the preset).
// +1_000 orchestrator / +1_500 worker (2026-12-20, M3): B站私信 trusted-DM acceptance + natural replies (dispatch.md),
// worker confirms risky commands once via human_action and gets the bili_dm route/command facts (work.md, executor/dsh.ts).
// +300 orchestrator (2026-12-20, ticket recall): the main-only `recall/…` resource line in orchestrator_read.
const BUDGET: Record<Role, number> = { orchestrator: 62_800, worker: 45_000 }
const PROMPTS = 'prompts/, skills/', TOOLS = 'src/app/tools/', SESSIONS = 'src/app/sessions.ts'
const NOTICES = 'src/app/notices.ts', LINKS = 'src/app/links.ts', ASSESSMENT = 'src/app/assessment.ts'
const EXECUTOR = 'src/executor/dsh.ts', ERRORS = 'src/core/errors.ts'
const TICKETS = 'src/core/tickets.ts', ASSIGNMENTS = 'src/core/assignments.ts'
/** Regex patterns compiled from `orchestrator_read` resource templates (`<…>` matches one path segment; `…` matches the rest). */
const RESOURCE_NAMES = RESOURCES.map(({ name }) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]+>/g, '[^/\\s]+').replace('…', '.+')}$`))
/** Report and assignment states, which text names as such; a ticket or a worker is in one of the card states (TICKET_STATES). */
const REPORT_WORDS = /^(ready|waiting|blocked|failed|progress|running|queued)$/
/** Retired terminology superseded by `docs/001`. */
const LEGACY: [word: string, pattern: RegExp][] = [['reopen', /reopen/i], ['event/', /(?<![\w-])event\//], ['task/', /(?<![\w-])task\//],
  ['member', /\bmembers?\b/i], ['topic', /\btopics?\b/i], ['admission_', /\badmission_/], ['guide/', /\bguide\//]]
/** Disallowed phrases in generated or static model-facing text. */
const BANNED: [rule: string, where: RegExp, phrase: RegExp][] = [
  ['An out-of-scope proactive ticket ends as dropped', /^worker (prompt from the runtime|input assignment \(inferred\))$/, /report blocked/i],
  ['A question goes back where the person who raised it wrote', /./, /always returns to the original|ask(?: promptly)? in the original ticket conversation/i],
  ['The main Session has no tool that messages a worker', /./, /request the answer through the worker/i],
  ['A stop goes through orchestrator_route, not through an assessment', /^assessment instructions$/, /decision=stop/i],
]
/** Known failures tolerated for now, by the file that owns the text; keep empty. */
const KNOWN_FAILURES: [owner: string, failure: string][] = []

const MEMBER = 'ou_alice', CHAT = 'oc_team'
const feishu = (id: string, text: string, overrides: Record<string, unknown> = {}) => feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT,
  chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, mentions: [{ id: 'ou_bot' }],
  create_time: String(Date.parse('2026-09-09T00:00:00Z') + Number(id) * 1000), ...overrides }, 'ou_bot', 'cli_bot')!
const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/)
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')

/** Start a configured Runtime on a fake DSH host (as in tests/runtime.spec.ts) that records registered tools, prompts, skills, and delivered messages per session. */
async function start() {
  const directory = mkdtempSync(join(tmpdir(), 'model-surface-'))
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  const answers: Record<string, string> = {
    [`git -C ${directory} rev-parse --show-toplevel`]: `${directory}\n`,
    [`git -C ${directory} remote get-url --push origin`]: 'https://github.com/acme/widgets.git\n',
    [`${AGENT} api user`]: '{"login":"agent-bot","id":7}',
    [`${AGENT} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
    [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT)}\0`,
    ['git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$']:
      `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT)}\0`,
  }
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const subprocess = { spawn: (spec: { argv: readonly string[] }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const collected = { stdout: reader(answers[argv.join(' ')] ?? ''), stderr: reader('') }
    return { done: Promise.resolve({ exitCode: 0, signal: null }), collected }
  } }
  const agents = new Map<string, { status: string }>()
  const tools = new Map<string, Map<string, Tool>>()
  const sections = new Map<string, Section>()
  const skills = new Map<string, Skill[]>()
  const inputs: { sessionId: string; text: string }[] = []
  const create = async ({ sessionId }: { sessionId: string }) => {
    if (agents.has(sessionId)) return
    const agentCtx = new Context()
    const own = new Map<string, Tool>(), registered: Skill[] = []
    tools.set(sessionId, own); skills.set(sessionId, registered)
    const register = (tool: Tool) => { own.set(tool.name, tool); return () => own.delete(tool.name) }
    agentCtx.reflect.provide('tools', { register, get: () => undefined, restrict: () => () => {}, guard: () => () => {} })
    agentCtx.reflect.provide('skills', { register: (skill: Skill) => { registered.push(skill); return () => {} } })
    const section = (spec: { text: Section }) => { sections.set(sessionId, spec.text); return () => {} }
    agentCtx.reflect.provide('systemPrompt', { section })
    const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
      // A pending message taken out, as DSH's inbox does by its id.
      remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
        const at = list.findIndex(message => message.id === id)
        if (at >= 0) list.splice(at, 1)
        return at >= 0
      }) }
    const record = (message: UserMessage) => {
      inputs.push({ sessionId, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
    }
    const deliver = (queue: UserMessage[]) => (message: UserMessage) => {
      queue.push(message); record(message); agents.get(sessionId)!.status = 'running'
    }
    const session = { id: sessionId, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} }
    agents.set(sessionId, { id: sessionId, ctx: agentCtx, inbox, followup: deliver(inbox.nextTurn), steer: deliver(inbox.nextStep),
      inject: record, status: 'idle', cancel: () => {}, whenIdle: async () => {}, session } as never)
  }
  const resolveAgent = async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }
  const ctx = new Context()
  const history = { read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }
  const services = { agents, llm: { resolveCallConfig: async (value: unknown) => value },
    workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) },
    sessionController: { create, resolveAgent, selectModel: async () => {}, rename: async () => {}, inspect: async () => ({ events: [] }) },
    sessionPersistence: { flush: async () => {}, open: async () => history }, permissionPresets: { set: () => {} }, subprocess,
    webServer: { host: '127.0.0.1', port: 3082, register: () => () => {} } }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const seed = new Store(join(directory, 'orchestrator.sqlite'))
  const github = { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }
  seed.saveSettings(SettingsSchema.parse({ ...seed.settings(), sources: { github, feishu: { enabled: true, config: { cli: BOT } } } }))
  seed.close()
  const runtime = new Runtime(ctx, testMachine({ stateDir: directory }), () => {})
  await runtime.ready
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  const settings = runtime.store.settings()
  const allowed = { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } }
  const feishuSource = { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } }
  runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: allowed }, eval: { ...settings.eval, mode: 'auto' },
    sources: { ...settings.sources, feishu: feishuSource } })
  const run = async (sessionId: string, name: string, args: unknown) =>
    await tools.get(sessionId)!.get(name)!.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>
  const stop = async () => { await runtime.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  return { ctx, runtime, agents, tools, sections, skills, inputs, run, stop }
}
type Host = Awaited<ReturnType<typeof start>>

/** Exercise the orchestrator and worker workflows so all runtime-generated prompt sections, cards, notices, and errors are emitted. */
async function drive(host: Host) {
  const { runtime, run } = host
  const master = runtime.orchestratorSessionId
  // Candidates wait, which the main Session decides in one call: a request it accepts, thanks it ignores, and plain chat in the
  // channel, a proactive candidate whose card shows it touches no rule, which it ignores from its card.
  const request = feishu('1', '@bot 修一下回归'), thanks = feishu('3', '@bot 谢谢'), chat = feishu('4', '中午吃什么', { mentions: [] })
  await runtime.receive(request); await runtime.receive(thanks); await runtime.receive(chat)
  const routed = await run(master, 'orchestrator_route', { decisions: [
    { kind: 'accept', trigger_id: request.id, title: '修复回归', worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' }, { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' }] }) as
    { results: { decision?: string; reason?: string; ticket?: { ticket_id: string } }[] }
  expect(routed.results.map(result => result.decision)).toEqual(['accept', 'ignore', 'ignore'])
  expect(routed.results[2]!.reason).toMatch(/^Ignored from its card/)
  const a = routed.results[0]!.ticket!.ticket_id
  const answer = { trigger_id: request.id, purpose: 'answer', text: '是配置。' }
  const refusal = await run(master, 'orchestrator_reply', answer).then(() => '', (error: Error) => error.message)
  const proposal = feishu('5', '把副标题改成“浏览网页”', { mentions: [] })
  await runtime.receive(proposal)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ items: [{ message_id: 'om_5', chat_id: CHAT }] })
  await run(master, 'orchestrator_eval', { trigger_id: proposal.id })
  const proactive = (await run(master, 'orchestrator_eval_decide', { trigger_id: proposal.id, decision: 'accept', title: '文案修订', worktree_name: 'copy-fix',
    scope: '改副标题', reason: 'explicit copy change', intent_evidence: 'quoted', acknowledgement: '收到，把副标题改成“浏览网页”。',
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'it names the text' } })).ticket as { ticket_id: string }
  const b = proactive.ticket_id
  await runtime.idle()
  const [workerA, workerB] = [a, b].map(workerSessionId) as [string, string]
  await run(workerA, 'orchestrator_report', { state: 'progress', summary: 'Needs a decision.', human_action: 'Desktop too?' })
  await run(workerA, 'orchestrator_report', { state: 'progress', summary: 'It reads the config.', human_action: null, reply_to_trigger_id: request.id })
  const other = feishu('9', '@bot 顺便看看这个')
  await runtime.receive(other)
  await run(master, 'orchestrator_route', { decisions: [{ kind: 'attach', ticket_id: a, trigger_id: other.id }] })
  await run(workerA, 'orchestrator_thread_unrelated', { thread: `feishu:${CHAT}:om_9`, reason: 'It asks for something else.' })
  await run(workerA, 'orchestrator_thread_follow', { thread: `feishu:${CHAT}:om_7`, reason: 'The same settings page.' })
  await runtime.receive(feishu('7', '@bot 这个页面的按钮也改一下'))
  const beyond = feishu('8', '另外把导出也做了', { mentions: [], root_id: 'om_1' })
  await runtime.receive(beyond)
  await runtime.idle()
  await run(workerA, 'orchestrator_trigger_handback', { trigger_id: beyond.id, reason: 'It asks for an export feature.' })
  await run(master, 'orchestrator_ticket_note', { ticket_id: a, text: 'Ticket B changes the same settings page.' })
  await runtime.pump()
  await runtime.idle()
  await run(workerA, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await runtime.receive(feishu('2', '再加一个按钮', { mentions: [], root_id: 'om_1' }))
  await vi.waitFor(async () => {
    await runtime.pump()
    expect(runtime.store.tickets.get(a)!.inputs.some(input => input.kind === 'resumed')).toBe(true)
  })
  const policy = runtime.store.settings().policy
  // The rule ticket b was accepted under changes, so its worker is told how; the one it was not is disabled, which tells no one.
  const rules = policy.rules.map(rule => rule.id === 'visual' ? { ...rule, enabled: false }
    : rule.id === 'copy' ? { ...rule, instruction: `${rule.instruction} Keep the wording short.` } : rule)
  await runtime.settings.save('policy', { ...policy, rules }, runtime.store.blockRevision('policy'), 'panel')
  // Worker b's turn ends: it is idle, as DSH says when it emits the event.
  host.agents.get(workerB)!.status = 'idle'
  host.ctx.emit('agent/status', { agent: host.agents.get(workerB), status: 'idle' } as never)
  await vi.waitFor(() => expect(latestAssignment(runtime.store.tickets.get(b)!)?.report?.state).toBe('waiting'))
  runtime.engine.requestStatus(b)
  // Resume runs once the status request reached the worker (whose Assignment is then busy rather than settled), so it gets the recovery note.
  await runtime.idle()
  expect(runtime.store.tickets.get(b)!.undelivered).toEqual([])
  runtime.executor.resume()
  await runtime.pump()
  await runtime.idle()
  return { a, b, workerA, workerB, refusal }
}

function walk(node: unknown, visit: (node: Record<string, unknown>, property?: string) => void, property?: string): void {
  if (Array.isArray(node)) { for (const item of node) walk(item, visit, property); return }
  if (!node || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  visit(record, property)
  for (const [name, value] of Object.entries(record)) {
    const properties = name === 'properties' && value && typeof value === 'object' ? Object.entries(value) : undefined
    if (properties) for (const [child, schema] of properties) walk(schema, visit, child)
    else walk(value, visit, ['anyOf', 'oneOf', 'allOf', 'items'].includes(name) ? property : undefined)
  }
}

/** Collect all model-visible text surfaces (prompt sections, tool schemas, skills, errors, and session inputs) with their owning module. */
function collect(host: Host, { a, b, workerA, workerB, refusal }: Awaited<ReturnType<typeof drive>>): Surface[] {
  const { runtime } = host
  const surfaces: Surface[] = []
  const config = runtime.prompts.current().config
  const shared = new Set(['runtime/shared', 'communication', 'scope', 'delivery', 'runtime/subscriptions', 'runtime/replies'])
  for (const [role, sessionId] of [['orchestrator', runtime.orchestratorSessionId], ['worker', workerA], ['worker', workerB]] as const) {
    const parts = promptParts(config, role)
    for (const { name, text } of parts) {
      surfaces.push({ where: `${role} prompt ${name}`, owner: PROMPTS, role: shared.has(name) ? 'both' : role, text })
    }
    // The revision line, the execution environment and the note on a proactive ticket come from the runtime.
    const generated = parts.reduce((text, part) => text.replace(part.text, ''), host.sections.get(sessionId)!({}))
    surfaces.push({ where: `${role} prompt from the runtime`, owner: SESSIONS, role, text: generated })
  }
  for (const [role, sessionId] of [['orchestrator', runtime.orchestratorSessionId], ['worker', workerA]] as const) {
    for (const tool of host.tools.get(sessionId)!.values()) {
      const descriptions = [tool.description]
      walk(tool.parameters, node => { if (typeof node.description === 'string') descriptions.push(node.description) })
      surfaces.push({ where: `${role} tool ${tool.name}`, owner: TOOLS, role, text: descriptions.join('\n') })
    }
  }
  for (const { name, description, content } of host.skills.get(runtime.orchestratorSessionId)!) {
    surfaces.push({ where: `skill ${name}`, owner: PROMPTS, role: 'both', text: `${description}\n${content}` })
  }
  surfaces.push({ where: 'orchestrator tool orchestrator_reply error', owner: ERRORS, role: 'orchestrator', text: refusal })
  for (const { text } of host.inputs.filter(input => input.sessionId === runtime.orchestratorSessionId)) {
    const value = JSON.parse(text) as Record<string, unknown>
    const kind = String(value.kind ?? Object.keys(value)[0])
    const owner = kind === 'candidate' ? LINKS : kind === 'worker_attention' ? TOOLS : kind === 'worker_report' ? EXECUTOR : NOTICES
    surfaces.push({ where: `orchestrator input ${kind}`, owner, role: 'orchestrator', text })
  }
  for (const [id, sessionId] of [[a, workerA], [b, workerB]] as const) {
    const ticket = runtime.store.tickets.get(id)!
    const assignment = ticket.execution!.assignment
    surfaces.push({ where: `worker input assignment (${ticket.mandate.strength})`, owner: EXECUTOR, role: 'worker', text: assignment })
    const card = (text: string) => { try { return JSON.parse(text) as Record<string, unknown> } catch { return undefined } }
    for (const { text } of host.inputs.filter(input => input.sessionId === sessionId)) {
      const input = ticket.inputs.find(item => item.kind === 'trigger' ? card(text)?.trigger_id === item.triggerId
        : inputMessage(item) === text)
      if (!input) continue
      // Text inputs are named by their id prefix; the restart note's id is a content hash, so it is named by its text.
      const kind = input.kind === 'trigger' ? input.context ? 'trigger (context)' : 'trigger' : input.kind !== 'text' ? input.kind
        : input.id.includes(':') ? input.id.split(':')[0]! : /host restarted/i.test(input.text) ? 'recovery' : 'text'
      const owner = kind === 'status' ? TICKETS : kind === 'recovery' ? ASSIGNMENTS : EXECUTOR
      surfaces.push({ where: `worker input ${kind}`, owner, role: 'worker', text })
    }
  }
  return surfaces
}

let host: Host
let sessions: Awaited<ReturnType<typeof drive>>
let surfaces: Surface[]
beforeAll(async () => {
  host = await start()
  sessions = await drive(host)
  surfaces = collect(host, sessions)
})
afterAll(async () => { await host?.stop() })
const toolsOf = (role: Role) => host.tools.get(role === 'orchestrator' ? host.runtime.orchestratorSessionId : sessions.workerA)!

/** Check collected surfaces for unregistered tools, invalid enum options, legacy terms, banned phrases, and cross-role tool references. */
function failures(): Map<string, string> {
  const found = new Map<string, string>()
  const options = new Map<string, Set<string>>()
  const schemas = [...toolsOf('orchestrator').values(), ...toolsOf('worker').values()].map(tool => tool.parameters)
  walk(schemas, (node, property) => {
    if (property && Array.isArray(node.enum)) options.set(property, new Set([...options.get(property) ?? [], ...node.enum.map(String)]))
  })
  for (const name of ['decision', 'purpose', 'state']) expect(options.has(name), `${name} has options`).toBe(true)
  const tools = { orchestrator: new Set(toolsOf('orchestrator').keys()), worker: new Set(toolsOf('worker').keys()) }
  const registered = (token: string) => tools.orchestrator.has(token) || tools.worker.has(token)
  const variables = new Set(host.runtime.ticketEnvironment(host.runtime.store.tickets.get(sessions.a)!).map(variable => variable.key))
  for (const { where, owner, role, text } of surfaces) {
    const fail = (problem: string) => found.set(`${where}: ${problem}`, owner)
    for (const [token] of text.matchAll(/\borchestrator_[a-z_]+/g)) if (!registered(token)) fail(`${token} is not a tool`)
    for (const [, name, values] of text.matchAll(/\b([a-z_]+)[=:] ?([a-z][a-z/-]*)/g)) {
      for (const value of options.has(name!) ? values!.split('/') : []) {
        if (!options.get(name!)!.has(value)) fail(`${name}=${value} is not an option`)
      }
    }
    for (const [word, pattern] of LEGACY) if (pattern.test(text)) fail(`legacy word "${word}"`)
    for (const [rule, scope, phrase] of BANNED) if (scope.test(where) && phrase.test(text)) fail(`breaks "${rule}"`)
    for (const [name] of text.matchAll(/\bDSH_SUPERAGENT_[A-Z][A-Z_]*[A-Z]\b/g)) if (!variables.has(name)) fail(`${name} is not a variable`)
    // A ticket's or worker's state is a card state; a report state is named with the word report.
    const states = [...text.matchAll(/\b([a-z]+(?:\/[a-z]+)*) (?:tickets?|workers?)\b/g), ...text.matchAll(/\b(?:tickets?|workers?) (?:is|are)(?: still)? ([a-z]+)\b/g)]
    for (const [phrase, word] of states) {
      if (word!.split('/').some(part => REPORT_WORDS.test(part)) && !(TICKET_STATES as readonly string[]).includes(word!)) fail(`"${phrase}" is not a card state`)
    }
    for (const [phrase] of text.matchAll(/\bwait(?:ing)? for (?:ready|waiting|blocked|failed)\b(?! report)/g)) fail(`"${phrase}" names a report state without report`)
    for (const [found] of text.matchAll(/\b(?:ticket|trigger|decision|prompts|prompt-preview|models|feishu|github)\/[^\s"'`,;)\]]*/g)) {
      const name = found.replace(/[.:]+$/, '')
      if (!RESOURCE_NAMES.some(pattern => pattern.test(name))) fail(`${name} is not a resource orchestrator_read reads`)
    }
    // Text only one role reads names the other role's tools only in a sentence that says the other role uses them.
    const other = role === 'orchestrator' ? 'worker' : role === 'worker' ? 'orchestrator' : undefined
    const names = other === 'worker' ? /\b(workers?|executors?)\b/i : /\b(orchestrator|main session)\b/i
    for (const sentence of sentences(text)) {
      for (const [, count] of sentence.matchAll(/\b(\d+)[- ]words?\b/g)) {
        const limit = /routing/i.test(sentence) ? NOTE_WORDS : IM_WORDS
        if (Number(count) !== limit) fail(`"${count} words" is not ${limit}`)
      }
      for (const [token] of other && !names.test(sentence) ? sentence.matchAll(/\borchestrator_[a-z_]+/g) : []) {
        if (!registered(token) || tools[role as Role].has(token)) continue
        fail(`tells the ${role} to use ${token}, which only the ${other} has`)
      }
    }
  }
  return found
}

it('collects both roles\' tools, prompts, skills and inputs', () => {
  expect([...toolsOf('worker').keys()].sort()).toEqual(['orchestrator_ack', 'orchestrator_read', 'orchestrator_report',
    'orchestrator_thread_follow',
    'orchestrator_thread_unrelated', 'orchestrator_trigger_handback', 'todo_write'])
  expect([...toolsOf('orchestrator').keys()]).toEqual(expect.arrayContaining(['orchestrator_route', 'orchestrator_eval_decide', 'orchestrator_reply']))
  // The one routing tool takes the place of four.
  for (const name of ['orchestrator_ticket_accept', 'orchestrator_ticket_attach', 'orchestrator_ticket_stop', 'orchestrator_trigger_ignore']) {
    expect(toolsOf('orchestrator').has(name)).toBe(false)
  }
  const wheres = new Set(surfaces.map(surface => surface.where))
  for (const where of ['orchestrator prompt runtime/dispatch', 'worker prompt runtime/work', 'skill dsh-superagent-github', 'skill dsh-superagent-feishu',
    'orchestrator prompt runtime/admission', 'orchestrator input candidate', 'orchestrator input worker_attention', 'orchestrator input worker_report',
    'orchestrator input thread_unrelated', 'orchestrator input ticket_ended', 'orchestrator input settings_saved', 'worker input assignment (explicit)',
    'worker input assignment (inferred)', 'worker input policy-changed', 'worker input resumed', 'worker input status',
    'worker input recovery', 'worker input note', 'worker input trigger (context)', 'orchestrator input follow_up',
    'orchestrator input thread_followed', 'orchestrator tool orchestrator_reply error']) expect(wheres).toContain(where)
  expect(sessions.refusal).not.toBe('')
})

it('names only registered tools, schema options, environment variables and glossary words, with the enforced word limits', () => {
  const found = failures(), known = new Map(KNOWN_FAILURES.map(([owner, failure]) => [failure, owner]))
  const drift = [...found].filter(([failure]) => !known.has(failure)).map(([failure, owner]) => `${owner}: ${failure}`)
  const fixed = [...known].filter(([failure]) => !found.has(failure))
    .map(([failure, owner]) => `${owner}: ${failure} (fixed: drop it from KNOWN_FAILURES)`)
  expect([...drift, ...fixed], 'model-facing text differs from KNOWN_FAILURES; each line starts with the owner of the text').toEqual([])
})

it('enforces the word limits the text states', async () => {
  expect(checkedImText(words(IM_WORDS))).toBe(words(IM_WORDS))
  expect(() => checkedImText(words(IM_WORDS + 1))).toThrow(`maximum is ${IM_WORDS}`)
  const attach = (note: string) =>
    host.run(host.runtime.orchestratorSessionId, 'orchestrator_route', { decisions: [{ kind: 'attach', ticket_id: 'unknown', trigger_id: 'unknown', note }] })
  // A note over the limit refuses its item alone; one at the limit goes on to the Engine, which knows no such ticket.
  expect(await attach(words(NOTE_WORDS + 1))).toEqual({ results: [expect.objectContaining({ refused: expect.stringContaining(`${NOTE_WORDS} words`) })] })
  expect(await attach(words(NOTE_WORDS))).toEqual({ results: [expect.objectContaining({ refused: expect.stringMatching(/Unknown (ticket|trigger)/) })] })
})

/** The enabled rules' lines of the main Session's Policy section, as the settings hold them now. */
const ruleLines = () => host.runtime.store.settings().policy.rules.filter(rule => rule.enabled).map(rule => `- ${rule.name} (${rule.id}): ${rule.instruction}`)
it.each(['orchestrator', 'worker'] as const)('keeps the %s within its character budget', role => {
  const ids = role === 'orchestrator' ? [host.runtime.orchestratorSessionId] : [sessions.workerA, sessions.workerB]
  // Strip machine-dependent variable values (such as directory paths), and the team's rules, before measuring prompt length.
  const builtIn = (text: string) => ruleLines().reduce((rest, line) => rest.replace(line, ''), text).replace(/ = "[^"\n]*"/g, ' = ""')
  const prompt = Math.max(...ids.map(id => builtIn(host.sections.get(id)!({})).length))
  const definitions = [...toolsOf(role).values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
  const tools = JSON.stringify(definitions).length
  expect(prompt + tools, `${prompt} characters of prompt and ${tools} of tools`).toBeLessThanOrEqual(BUDGET[role])
})

it('keeps the routing rules in dispatch, which says the main Session may accept the rest of a stop message as new work', () => {
  const route = toolsOf('orchestrator').get('orchestrator_route')!.description
  const dispatch = surfaces.find(surface => surface.where === 'orchestrator prompt runtime/dispatch')!.text
  expect(dispatch).toContain('you may accept the rest of the message as new work')
  expect(dispatch).toContain('decide those whose card already settles them in one orchestrator_route call')
  expect(route).not.toMatch(/needs a new ticket on another explicit instruction/)
})

it('exposes the optional worker_kind choice in dispatch and both accept tools, with engineer as the default', () => {
  const dispatch = surfaces.find(surface => surface.where === 'orchestrator prompt runtime/dispatch')!.text
  expect(dispatch).toContain('worker_kind: engineer (default)')
  expect(dispatch).toContain('worker_kind: research')
  const route = JSON.stringify(toolsOf('orchestrator').get('orchestrator_route')!.parameters)
  const decide = JSON.stringify(toolsOf('orchestrator').get('orchestrator_eval_decide')!.parameters)
  for (const schema of [route, decide]) {
    expect(schema).toContain('"worker_kind"')
    expect(schema).toContain('engineer (default)')
    expect(schema).toContain('research')
  }
  expect(decide).toContain('"enum":["engineer","research"]')
})

it('lists in the main Session\'s Policy section exactly the enabled rules, as the drive\'s save left them', () => {
  const text = host.sections.get(host.runtime.orchestratorSessionId)!({}), at = text.indexOf('## Policy')
  const listed = text.slice(at, text.indexOf('\n\n', at)).split('\n').filter(line => line.startsWith('- '))
  expect(listed).toEqual(ruleLines())
  // The drive disabled the visual rule and changed the copy rule's instruction.
  expect(listed).toEqual([expect.stringMatching(/^- .* \(copy\): .*Keep the wording short\.$/)])
})

interface FakeTool { name: string; description?: string; parameters?: unknown; output?: unknown; execute?: unknown }
type Guard = (execution?: { name: string; arguments: unknown }) => string | undefined

/**
 * Models the parts of DSH's ToolsService the Sessions touch: global tools, the preset's inherited tools, and the
 * Agent's own tools. `restrict` masks only inherited tools; `allow` names must be inherited, `deny` accepts any name.
 */
function scopedTools(ctx: Context, owner: object) {
  const globalTools = new Map<string, FakeTool>()
  const presetTools = new Map<string, FakeTool>()
  const registryTools = new Map<string, FakeTool>()
  const registryVisible = new Set<string>()
  const own = new Map<string, FakeTool>()
  const rules: { allow?: Set<string>; deny?: Set<string> }[] = []
  const guards: Guard[] = []
  const knownInherited = () => new Set([...globalTools.keys(), ...presetTools.keys(), ...registryTools.keys()])
  const admits = (name: string) => rules.every(rule => (rule.allow === undefined || rule.allow.has(name)) && !(rule.deny?.has(name) ?? false))
  const inheritedVisible = (name: string) =>
    (globalTools.has(name) || presetTools.has(name) || (registryTools.has(name) && registryVisible.has(name))) && admits(name)
  const visibleNames = (): string[] => {
    const names = new Set(own.keys())
    for (const name of new Set([...globalTools.keys(), ...presetTools.keys()])) if (inheritedVisible(name)) names.add(name)
    for (const name of registryTools.keys()) if (registryVisible.has(name) && admits(name)) names.add(name)
    return [...names]
  }
  const emit = ctx.emit.bind(ctx) as (name: string, ...args: unknown[]) => void
  const change = () => { emit('tools/change') }
  const service = {
    register: vi.fn((tool: FakeTool) => { own.set(tool.name, tool); change(); return () => { own.delete(tool.name); change() } }),
    get: vi.fn((name: string, scope?: object) => {
      // The unscoped view lists global tools and an included registry's entries even before an Agent sees them.
      if (scope === undefined) return globalTools.has(name) || registryTools.has(name) ? { name } : undefined
      if (scope !== owner) return globalTools.has(name) || presetTools.has(name) ? { name } : undefined
      return own.has(name) || inheritedVisible(name) ? { name } : undefined
    }),
    getAll: vi.fn((scope?: object) => {
      if (scope === undefined) return [...new Set([...globalTools.keys(), ...registryTools.keys()])].map(name => ({ name }))
      if (scope !== owner) return [...new Set([...globalTools.keys(), ...presetTools.keys()])].map(name => ({ name }))
      return visibleNames().map(name => ({ name }))
    }),
    restrict: vi.fn((filter: { allow?: string[]; deny?: string[] }) => {
      const known = knownInherited()
      if (filter.allow !== undefined) {
        const unknown = filter.allow.filter(name => !known.has(name))
        if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${unknown.map(name => `"${name}"`).join(', ')}`)
      }
      const rule = { ...filter.allow === undefined ? {} : { allow: new Set(filter.allow) }, ...filter.deny === undefined ? {} : { deny: new Set(filter.deny) } }
      rules.push(rule)
      change()
      return () => {
        const at = rules.indexOf(rule)
        if (at >= 0) rules.splice(at, 1)
        change()
      }
    }),
    guard: vi.fn((guard: Guard) => { guards.push(guard); return () => { const at = guards.indexOf(guard); if (at >= 0) guards.splice(at, 1) } }),
  }
  return {
    service, rules, guards, visible: visibleNames,
    addGlobal: (name: string) => { globalTools.set(name, { name }); change() },
    addPreset: (name: string) => { presetTools.set(name, { name }); change() },
    addRegistry: (name: string) => { registryTools.set(name, { name }) },
    // A per-Agent provider setting availability later does not emit tools/change (DSH's AgentToolRegistry.set()).
    setRegistry: (names: string[]) => { registryVisible.clear(); for (const name of names) registryVisible.add(name) },
  }
}

interface WorkerAgent { id: string; ctx: Context; status: string; session: { id: string; header: Record<string, unknown>; snapshotEvents: () => never[] } }

/** A decorated-worker fixture with ticket `t1`, one own tool, and a real Context for tool/agent events. */
async function workerHarness(kind: 'engineer' | 'research' = 'engineer') {
  const ctx = new Context()
  const ticket: { id: string; ended?: unknown; workerKind?: string } = { id: 't1', workerKind: kind }
  const agentCtx = new Context()
  const agent: WorkerAgent = { id: 'worker-t1', ctx: agentCtx, status: 'idle',
    session: { id: 'worker-t1', header: { agentPreset: kind === 'research' ? 'dsh-superagent-researcher' : 'dsh-superagent-worker' }, snapshotEvents: () => [] } }
  const agents = new Map<string, WorkerAgent>([['worker-t1', agent]])
  ctx.reflect.provide('agents' as never, { get: (id: string) => agents.get(id) } as never)
  const tools = scopedTools(ctx, agent)
  agentCtx.reflect.provide('tools', tools.service)
  agentCtx.reflect.provide('skills', { register: () => () => {} })
  agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
  const store = {
    tickets: { get: (id: string) => id === ticket.id ? ticket : undefined },
    settings: () => ({ eval: { model: null }, executor: { model: null } }),
    get: vi.fn(() => undefined), set: vi.fn(), keys: vi.fn(() => []),
  }
  const bindWorkerEnvironment = vi.fn(() => true)
  const host = {
    context: ctx, store,
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => ({ revision: 1, config: { skills: {} } }),
      compose: () => '', skills: () => new Map() },
    effects: { handle: vi.fn(), enqueue: vi.fn(), idle: vi.fn(), pending: vi.fn() },
    health: { set: vi.fn() }, orchestratorSessionId: 'orchestrator-test', lifetime: new AbortController().signal,
    closing: () => false, environment: () => [], workerEnvironment: () => ({}), bindWorkerEnvironment,
    tools: (_agent: unknown, ticketArg?: unknown) => ticketArg === undefined ? []
      : [{ name: 'orchestrator_report', description: 'report', schema: z.object({}), execute: async () => ({}) }],
  } as unknown as SessionsHost
  const sessions = new Sessions(host)
  sessions.install()
  const parallel = ctx.parallel.bind(ctx) as (name: string, ...args: unknown[]) => Promise<unknown>
  const emit = ctx.emit.bind(ctx) as (name: string, ...args: unknown[]) => void
  return {
    ctx, agent, agents, ticket, tools, sessions, bindWorkerEnvironment,
    created: async (target: WorkerAgent = agent) => { await parallel('agent/created', { agent: target }) },
    status: (status: string, target: WorkerAgent = agent) => { emit('agent/status', { agent: target, status }) },
  }
}

/** A decorated-router fixture: the two read-only preset tools, a global tool, the router's own tools and host CUA. */
async function routerHarness() {
  const ctx = new Context()
  const agentCtx = new Context()
  const agent: WorkerAgent = { id: 'orchestrator-test', ctx: agentCtx, status: 'idle',
    session: { id: 'orchestrator-test', header: { agentPreset: ROUTER_PRESET }, snapshotEvents: () => [] } }
  const agents = new Map<string, WorkerAgent>([[agent.id, agent]])
  ctx.reflect.provide('agents' as never, { get: (id: string) => agents.get(id) } as never)
  const tools = scopedTools(ctx, agent)
  agentCtx.reflect.provide('tools', tools.service)
  agentCtx.reflect.provide('skills', { register: () => () => {} })
  agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
  const store = {
    tickets: { get: () => undefined },
    settings: () => ({ eval: { model: null }, executor: { model: null } }),
    get: vi.fn(() => undefined), set: vi.fn(), keys: vi.fn(() => []),
  }
  const host = {
    context: ctx, store,
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => ({ revision: 1, config: { skills: {} } }),
      compose: () => '', skills: () => new Map() },
    effects: { handle: vi.fn(), enqueue: vi.fn(), idle: vi.fn(), pending: vi.fn() },
    health: { set: vi.fn() }, orchestratorSessionId: agent.id, lifetime: new AbortController().signal,
    closing: () => false, environment: () => [], workerEnvironment: () => ({}), bindWorkerEnvironment: vi.fn(() => true),
    tools: (_agent: unknown, ticketArg?: unknown) => ticketArg === undefined
      ? [{ name: 'orchestrator_route', description: 'route', schema: z.object({}), execute: async () => ({}) },
         { name: 'orchestrator_read', description: 'read', schema: z.object({}), execute: async () => ({}) }]
      : [],
  } as unknown as SessionsHost
  const sessions = new Sessions(host)
  sessions.install()
  const parallel = ctx.parallel.bind(ctx) as (name: string, ...args: unknown[]) => Promise<unknown>
  return { ctx, agent, agents, tools, sessions, created: async () => { await parallel('agent/created', { agent }) } }
}

describe('worker tool restriction', () => {
  it('keeps a research worker to the research tools under the same deny mask, without denying a work tool', async () => {
    const host = await workerHarness('research')
    const { tools } = host
    // The researcher preset has no skill-filesystem/tool-skill, so its surface has no skill tool (or skill catalog).
    const offered = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'todo_write']
    for (const name of offered) tools.addPreset(name)
    for (const name of ['ask_user_question', 'plugin_manager', 'schedule_create']) tools.addGlobal(name)
    tools.service.register({ name: 'cua_run_code' })
    await host.created()
    expect(tools.rules.every(rule => rule.allow === undefined)).toBe(true)
    expect(tools.visible()).toEqual(expect.arrayContaining([...offered, 'orchestrator_report']))
    for (const name of ['ask_user_question', 'plugin_manager', 'schedule_create']) expect(tools.visible()).not.toContain(name)
    const deny = tools.rules.flatMap(rule => [...rule.deny ?? []])
    expect(deny).toEqual(expect.arrayContaining(['ask_user_question', 'plugin_manager', 'schedule_create']))
    expect(deny.filter(name => WORK_TOOLS.includes(name))).toEqual([])
    // Research workers keep host CUA too, with no local guard: per-application approval belongs to the host CUA plugin.
    expect(deny).not.toContain('cua_run_code')
    expect(tools.visible()).toContain('cua_run_code')
    expect(tools.guards.some(guard => guard({ name: 'cua_run_code', arguments: {} }) === CUA_DENIED)).toBe(false)
    expect(host.bindWorkerEnvironment).not.toHaveBeenCalled()
    // The preset offers no shell, job, subagent or skill tool; the deny mask never requires them.
    for (const name of ['bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'subagent', 'skill']) expect(tools.visible()).not.toContain(name)
  })

  it('adds only read-only memory and Bilibili lookups to the work tools, keeping mutating tools out and CUA available', async () => {
    // The host plugins register these tools globally (meow-memory / dsh-memory-own and dsh-bili-scroll), and DSH's
    // ToolsService.view inherits every global tool for the worker preset; only WORK_TOOLS decides which stay unmasked.
    const readOnly = ['memory_project', 'memory_search', 'memory_read', 'bili_status', 'bili_search', 'bili_comments', 'bili_subtitle',
      'bili_frames', 'bili_cover', 'bili_whoami']
    const mutating = ['bili_config', 'bili_reply', 'bili_run', 'bili_setup', 'bili_login_start', 'bili_login_poll', 'memory_remember',
      'memory_update', 'memory_dream', 'memory_find_similar', 'memory_home', 'ask_user_question', 'present']
    for (const name of readOnly) expect(WORK_TOOLS, name).toContain(name)
    for (const name of mutating) expect(WORK_TOOLS, name).not.toContain(name)
    expect(WORK_TOOLS).toContain('cua_run_code')
    // Workers see the read-only MCP tools when the profile offers them as globals; write/config tools remain masked.
    const host = await workerHarness()
    const { tools } = host
    for (const name of [...readOnly, ...mutating]) tools.addGlobal(name)
    tools.service.register({ name: 'cua_run_code' })
    await host.created()
    for (const name of readOnly) {
      expect(tools.visible(), name).toContain(name)
      expect(tools.guards.every(guard => guard({ name, arguments: {} }) === undefined), name).toBe(true)
    }
    for (const name of mutating) expect(tools.visible(), name).not.toContain(name)
    const deny = tools.rules.flatMap(rule => [...rule.deny ?? []])
    expect(deny).toEqual(expect.arrayContaining(mutating))
    expect(deny.filter(name => WORK_TOOLS.includes(name))).toEqual([])
    // CUA stays visible on the Agent's own layer, is in WORK_TOOLS so the deny mask never hides it, and no local guard denies it.
    // Its per-application approval belongs to the host CUA plugin (not exercised by this fake tool surface).
    expect(tools.visible()).toContain('cua_run_code')
    expect(deny).not.toContain('cua_run_code')
    expect(tools.guards.some(guard => guard({ name: 'cua_run_code', arguments: {} }) === CUA_DENIED)).toBe(false)
  })

  it('keeps the final preset work tools and hides non-work tools when the preset registers them in two late batches', async () => {
    const host = await workerHarness()
    const { tools } = host
    // First batch: only part of the preset's work tools are present when the Agent is decorated. The old parent-scope
    // lookup saw only global tools (here web_fetch), restricted with allow:['web_fetch'], and masked every later tool.
    tools.addGlobal('web_fetch')
    tools.addGlobal('ask_user_question')
    for (const name of ['read', 'grep', 'bash', 'pwsh', 'plugin_manager']) tools.addPreset(name)
    await host.created()
    expect(tools.rules.every(rule => rule.allow === undefined)).toBe(true)
    expect(tools.visible()).toEqual(expect.arrayContaining(['read', 'grep', 'bash', 'pwsh', 'web_fetch', 'orchestrator_report']))
    expect(tools.visible()).not.toContain('ask_user_question')
    expect(tools.visible()).not.toContain('plugin_manager')

    // Second batch arrives later: more preset work tools and a non-work tool. A tools/change refresh masks the new
    // non-work tool without touching any work tool, so all work tools are visible once offered.
    const late = ['write', 'edit', 'read_image', 'glob', 'job_output', 'job_list', 'job_kill', 'web_search', 'skill',
      'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
    for (const name of late) tools.addPreset(name)
    tools.addPreset('apply_patch')
    const expected = WORK_TOOLS.filter(name => ['read', 'grep', 'bash', 'pwsh', 'web_fetch', ...late].includes(name))
    expect(expected).toEqual(expect.arrayContaining(['read', 'pwsh', 'web_search', 'subagent', 'interrupt_agent', 'web_fetch']))
    expect(tools.visible()).toEqual(expect.arrayContaining([...expected, 'orchestrator_report']))
    expect(tools.visible()).not.toContain('apply_patch')
    expect(tools.visible()).not.toContain('ask_user_question')
    expect(tools.visible()).not.toContain('plugin_manager')
    // The deny mask only names non-work tools: it never requires knowing which work tools the preset will offer.
    const deny = tools.rules.flatMap(rule => [...rule.deny ?? []])
    expect(deny.filter(name => WORK_TOOLS.includes(name))).toEqual([])
    expect(deny).toEqual(expect.arrayContaining(['ask_user_question', 'plugin_manager', 'apply_patch']))
    // A non-work tool registered globally after the first mask is denied on the same tools/change signal.
    tools.addGlobal('never-maskable')
    expect(tools.visible()).not.toContain('never-maskable')
    // Host CUA registers cua_run_code on the Agent's own layer (exempt from restrict masks), and WORK_TOOLS lists it so
    // the deny mask never names it; host CUA's own approval gate applies, not a local guard. The worker's own
    // orchestrator_* tools, read and cua_run_code all stay callable here.
    tools.service.register({ name: 'cua_run_code' })
    expect(tools.rules.flatMap(rule => [...rule.deny ?? []])).not.toContain('cua_run_code')
    expect(tools.visible()).toContain('cua_run_code')
    for (const name of ['orchestrator_report', 'read', 'cua_run_code']) {
      expect(tools.guards.every(guard => guard({ name, arguments: {} }) === undefined), name).toBe(true)
    }
  })

  it('allows per-Agent registry work tools set later without tools/change and masks non-work ones before a turn', async () => {
    const host = await workerHarness()
    const { tools } = host
    tools.addPreset('read')
    tools.addGlobal('web_fetch')
    tools.addRegistry('web_search')
    tools.addRegistry('plan')
    // Not visible yet for this Agent: the provider sets availability asynchronously after decoration.
    await host.created()
    expect(tools.visible()).not.toContain('web_search')
    expect(tools.visible()).not.toContain('plan')
    tools.setRegistry(['web_search', 'plan']) // no tools/change emitted
    // agent/status running is delivered before the next step captures its tools: the mask refreshes, denying the
    // newly available non-work tool while the newly available work tool stays allowed without any allow list.
    host.status('running')
    expect(tools.visible()).toContain('web_search')
    expect(tools.visible()).not.toContain('plan')
    expect(tools.rules.flatMap(rule => [...rule.deny ?? []])).toContain('plan')
    // The ticket guard still applies independently of the tool mask.
    expect(tools.guards.every(guard => guard({ name: 'read', arguments: {} }) === undefined)).toBe(true)
    host.ticket.ended = { outcome: 'completed' }
    expect(tools.guards.some(guard => guard({ name: 'read', arguments: {} }) === 'Ticket ended; new work needs a new authorized ticket')).toBe(true)
  })

  it('gives a subagent below a worker the work-tool mask and leaves an unrelated Session alone', async () => {
    const host = await workerHarness()
    const { ctx, tools, agents } = host
    tools.addPreset('read')
    tools.addGlobal('web_fetch')
    tools.addPreset('ask_user_question')
    await host.created()
    expect(tools.visible()).not.toContain('ask_user_question')
    const makeAgent = async (id: string, header: Record<string, unknown>) => {
      const agentCtx = new Context()
      const agent: WorkerAgent = { id, ctx: agentCtx, status: 'idle', session: { id, header, snapshotEvents: () => [] } }
      const scoped = scopedTools(ctx, agent)
      agentCtx.reflect.provide('tools', scoped.service)
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      agents.set(id, agent)
      scoped.addGlobal('web_fetch')
      scoped.addPreset('read')
      scoped.addPreset('ask_user_question')
      await host.created(agent)
      return scoped
    }
    const child = await makeAgent('child-1', { agentPreset: 'standard', parentSession: 'worker-t1' })
    expect(child.visible()).toEqual(expect.arrayContaining(['read', 'web_fetch']))
    expect(child.visible()).not.toContain('ask_user_question')
    expect(child.rules.flatMap(rule => [...rule.deny ?? []])).toContain('ask_user_question')
    expect(child.guards.some(guard => guard({ name: 'read', arguments: {} }) === 'Ticket ended; new work needs a new authorized ticket')).toBe(false)
    // A subagent of an unrelated Session (no worker ancestor) is not restricted or guarded.
    const other = await makeAgent('child-2', { agentPreset: 'standard', parentSession: 'someone-else' })
    expect(other.rules).toEqual([])
    expect(other.guards).toEqual([])
  })

  it('gives a subagent below a front Session no local CUA guard or work mask (host CUA approval decides)', async () => {
    const host = await workerHarness()
    const { ctx, agents } = host
    const agentCtx = new Context()
    const child: WorkerAgent = { id: 'front-child-1', ctx: agentCtx, status: 'idle',
      session: { id: 'front-child-1', header: { agentPreset: 'standard', parentSession: 'front-window' }, snapshotEvents: () => [] } }
    const scoped = scopedTools(ctx, child)
    agentCtx.reflect.provide('tools', scoped.service)
    agentCtx.reflect.provide('skills', { register: () => () => {} })
    agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
    agents.set('front-child-1', child)
    scoped.addPreset('read')
    scoped.service.register({ name: 'cua_run_code' })
    await host.created(child)
    expect(scoped.visible()).toContain('cua_run_code')
    expect(scoped.rules).toEqual([])
    expect(scoped.guards).toEqual([])
  })

  it('keeps cua_run_code available to a worker and its subagent with no CUA guard, leaving ticket liveness as the only local guard', async () => {
    const host = await workerHarness()
    const { ctx, tools, agents } = host
    tools.addPreset('read')
    tools.service.register({ name: 'cua_run_code' })
    await host.created()
    const cua = { name: 'cua_run_code', arguments: {} }
    expect(tools.visible()).toContain('cua_run_code')
    expect(tools.guards.some(guard => guard(cua) === CUA_DENIED)).toBe(false)
    expect(tools.guards.every(guard => guard(cua) === undefined)).toBe(true)
    for (const name of ['orchestrator_report', 'read']) expect(tools.guards.every(guard => guard({ name, arguments: {} }) === undefined)).toBe(true)
    // Ending the ticket still refuses every worker tool, CUA included; that liveness guard is the only local guard.
    host.ticket.ended = { outcome: 'completed' }
    expect(tools.guards.some(guard => guard(cua) === 'Ticket ended; new work needs a new authorized ticket')).toBe(true)
    host.ticket.ended = undefined
    // The subagent below the worker gets the same policy through workOnly: cua_run_code is available and no local CUA guard exists.
    const agentCtx = new Context()
    const child: WorkerAgent = { id: 'child-1', ctx: agentCtx, status: 'idle',
      session: { id: 'child-1', header: { agentPreset: 'standard', parentSession: 'worker-t1' }, snapshotEvents: () => [] } }
    const scoped = scopedTools(ctx, child)
    agentCtx.reflect.provide('tools', scoped.service)
    agentCtx.reflect.provide('skills', { register: () => () => {} })
    agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
    agents.set('child-1', child)
    scoped.addPreset('read')
    scoped.service.register({ name: 'cua_run_code' })
    await host.created(child)
    expect(scoped.visible()).toContain('cua_run_code')
    expect(scoped.guards.some(guard => guard(cua) === CUA_DENIED)).toBe(false)
    expect(scoped.guards.every(guard => guard(cua) === undefined)).toBe(true)
    for (const name of ['read', 'orchestrator_report']) expect(scoped.guards.every(guard => guard({ name, arguments: {} }) === undefined)).toBe(true)
    // Releasing the decorated Sessions disposes the ticket guards; CUA never had a guard to lift.
    host.sessions.dispose()
    expect(tools.guards).toEqual([])
    expect(scoped.guards).toEqual([])
  })
})

describe('router tool surface and CUA guard', () => {
  it('keeps only read/read_image and its own orchestrator_* tools, denies cua_run_code, and restores the surface on dispose', async () => {
    const host = await routerHarness()
    const { tools, sessions } = host
    tools.addPreset('read')
    tools.addPreset('read_image')
    tools.addGlobal('ask_user_question')
    tools.addGlobal('web_fetch')
    tools.service.register({ name: 'cua_run_code' })
    await host.created()
    // The allow list names only tools the router preset's tool-fs inherits; every other inherited or global tool is masked.
    expect(tools.rules).toHaveLength(1)
    expect([...tools.rules[0]!.allow ?? []]).toEqual(ROUTER_TOOLS)
    expect(new Set(tools.visible())).toEqual(new Set(['cua_run_code', 'read', 'read_image', 'orchestrator_route', 'orchestrator_read']))
    // Host CUA's own-layer tool stays visible (restrict cannot mask it) but its call is denied; the own orchestrator_* tools
    // and the read-only filesystem tools pass the guard.
    expect(tools.guards.some(guard => guard({ name: 'cua_run_code', arguments: {} }) === CUA_DENIED)).toBe(true)
    for (const name of ['read', 'read_image', 'orchestrator_route', 'orchestrator_read']) {
      expect(tools.guards.every(guard => guard({ name, arguments: {} }) === undefined), name).toBe(true)
    }
    // The guard and the mask are disposers: releasing the Session lifts the CUA denial and the restriction.
    sessions.dispose()
    expect(tools.guards).toEqual([])
    expect(tools.rules).toEqual([])
  })
})

interface PromptPiece { name: string; text: string }
interface PromptAssemblyLike { sections: PromptPiece[]; contexts: never[]; tools: never[]; variables: Record<string, never> }
/** Run the per-Agent `system-prompt/assemble` waterfall over a fake Agent context, as DSH's loop does for its hooks. */
async function assemblePrompt(agent: { ctx: Context }, sections: PromptPiece[]): Promise<Record<string, string>> {
  const assembly: PromptAssemblyLike = { sections: sections.map(section => ({ ...section })), contexts: [], tools: [], variables: {} }
  const ctx = agent.ctx as unknown as {
    waterfall(target: object, event: string, value: PromptAssemblyLike, context: object, next: () => Promise<PromptAssemblyLike>): Promise<PromptAssemblyLike>
  }
  const result = await ctx.waterfall({}, 'system-prompt/assemble', assembly, {}, () => Promise.resolve(assembly))
  return Object.fromEntries(result.sections.map(section => [section.name, section.text]))
}
const promptPieces = (): PromptPiece[] => [
  { name: 'other:section', text: 'other guidance' },
  { name: 'computer-use:dsh-cua', text: 'CUA program guidance' },
]

describe('host CUA system-prompt guidance by role', () => {
  it('keeps computer-use:dsh-cua for engineer and researcher workers across plugin stop and Agent disposal', async () => {
    for (const kind of ['engineer', 'research'] as const) {
      const host = await workerHarness(kind)
      await host.created()
      const kept = await assemblePrompt(host.agent, promptPieces())
      expect(kept['computer-use:dsh-cua'], kind).toBe('CUA program guidance')
      expect(kept['other:section']).toBe('other guidance')
      if (kind === 'engineer') host.sessions.dispose()
      else host.ctx.emit('agent/disposed', { agent: host.agent } as never)
      const restored = await assemblePrompt(host.agent, promptPieces())
      expect(restored['computer-use:dsh-cua'], kind).toBe('CUA program guidance')
      expect(restored['other:section']).toBe('other guidance')
    }
  })

  it('keeps computer-use:dsh-cua for unrelated standard Sessions, a worker subagent and the worker itself', async () => {
    const host = await workerHarness()
    await host.created()
    const makeAgent = async (id: string, header: Record<string, unknown>) => {
      const agentCtx = new Context()
      const agent: WorkerAgent = { id, ctx: agentCtx, status: 'idle', session: { id, header, snapshotEvents: () => [] } }
      const scoped = scopedTools(host.ctx, agent)
      agentCtx.reflect.provide('tools', scoped.service)
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      host.agents.set(id, agent)
      await host.created(agent)
      return agent
    }
    const other = await makeAgent('session-standard', { agentPreset: 'standard' })
    expect((await assemblePrompt(other, promptPieces()))['computer-use:dsh-cua']).toBe('CUA program guidance')
    const child = await makeAgent('child-1', { agentPreset: 'standard', parentSession: 'worker-t1' })
    expect((await assemblePrompt(child, promptPieces()))['computer-use:dsh-cua']).toBe('CUA program guidance')
    expect((await assemblePrompt(host.agent, promptPieces()))['computer-use:dsh-cua']).toBe('CUA program guidance')
  })

  it('blanks the section for the hidden router Agent only and restores it when the plugin stops', async () => {
    const host = await routerHarness()
    host.tools.addPreset('read')
    host.tools.addPreset('read_image')
    await host.created()
    const hidden = await assemblePrompt(host.agent, promptPieces())
    expect(hidden['computer-use:dsh-cua']).toBe('')
    expect(hidden['other:section']).toBe('other guidance')
    host.sessions.dispose()
    expect((await assemblePrompt(host.agent, promptPieces()))['computer-use:dsh-cua']).toBe('CUA program guidance')
  })
})
