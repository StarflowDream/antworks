import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { Engine, key, type Assessor, type Executor, type Trigger } from '../src/core/index.ts'
import { Commands, CliError } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import { Config, machineOf, resolveDeployment, type Probe } from '../src/deployment.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import { githubKind, pollRound } from '../src/sources/github.ts'
import { githubChannel, githubAddress, githubState, githubThreadId, githubThreadKey,
  issueTrigger, parseGithubThread, pullTrigger } from '../src/sources/github-trigger.ts'
import { sendGithub, githubLink } from '../src/sources/github-channel.ts'
import { claimPull, observePull, pullEndNotices, type Pull } from '../src/sources/github-pull.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'

const A = 'StarflowDream/antworks'
const B = 'StarflowDream/anttrail'
const C = 'StarflowDream/honeykeep'
const OTHER = 'StarflowDream/other'
const AGENT = 'agent-bot'
const settingsFor = (config: Record<string, unknown>, extra: Record<string, unknown> = {}) => SettingsSchema.parse({
  policy: { sources: { github: { allowed: [{ id: 'alice' }] } } }, eval: { mode: 'auto' },
  sources: { github: { enabled: true, config: { repositories: [{ name: A }, { name: B }, { name: C }], cli: 'gh', ...config } } }, ...extra,
})
const at = (ago = 0) => new Date(Date.now() - ago * 3600_000).toISOString()
const issue = (repository: string, number: number, fields: Record<string, unknown> = {}) => ({
  id: 1000 + number, number, title: `Issue ${number}`, body: '@agent-bot please fix', state: 'open', created_at: at(0), updated_at: at(0),
  html_url: `https://github.com/${repository}/issues/${number}`, user: { login: 'alice', type: 'User' }, ...fields,
})
const pr = (repository: string, number: number, fields: Record<string, unknown> = {}) => ({
  number, title: `PR ${number}`, state: 'open', html_url: `https://github.com/${repository}/pull/${number}`, body: 'details',
  user: { login: AGENT }, created_at: at(0), auto_merge: null,
  head: { sha: `sha-${repository.split('/')[1]}-${number}`, ref: 'agent/fix-shared', repo: { full_name: repository } }, ...fields,
})
const notification = (repository: string, number: number, kind: 'issues' | 'pulls' = 'issues') => ({
  id: `n-${repository}-${number}`, updated_at: at(0), reason: 'mention', repository: { full_name: repository },
  subject: { url: `https://api.github.com/repos/${repository}/${kind}/${number}`, type: kind === 'pulls' ? 'PullRequest' : 'Issue', title: '' },
})

function setup(config: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'multi-repo-'))
  const store = new Store(join(dir, 'db.sqlite'))
  store.saveSettings(settingsFor(config))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(githubKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const deployment = testDeployment({ repository: A, repositories: [A, B, C] })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: () => {} }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive }
  const ctx = sourceContextOf(parts, { kind: 'github', health: ['github'] })
  return { store, ctx, commands, receive, dir, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const json = (value: unknown, args: readonly string[]): string =>
  typeof value === 'string' ? value : JSON.stringify(args.includes('--slurp') ? [value] : value)

afterEach(() => { vi.restoreAllMocks() })

describe('GitHub multi-repository configuration', () => {
  it('normalizes legacy repository and repositories rows, rejecting duplicates and a changed primary', () => {
    expect(githubKind.schema.parse({})).toMatchObject({ repository: '', repositories: [] })
    expect(githubKind.schema.parse({ repository: A, cli: 'gh' })).toMatchObject({ repository: A, repositories: [{ name: A }], cli: 'gh' })
    expect(githubKind.schema.parse({ repositories: [{ name: A }, { name: B }], cli: 'gh' })).toMatchObject({ repository: A, repositories: [{ name: A }, { name: B }] })
    expect(githubKind.schema.parse({ repository: A, repositories: [{ name: A }, { name: B }] }).repositories).toEqual([{ name: A }, { name: B }])
    expect(() => githubKind.schema.parse({ repositories: [{ name: A }, { name: 'starflowdream/ANTWORKS' }] })).toThrow(/Duplicate repository/)
    expect(() => githubKind.schema.parse({ repository: A, repositories: [{ name: B }] })).toThrow(/first repository must be the primary repository/)
    // An explicit empty rows list clears both the legacy alias and the canonical list.
    expect(githubKind.schema.parse({ repository: A, repositories: [] })).toMatchObject({ repository: '', repositories: [] })
  })
  it('verifies push access to every repository, failing the whole setup and naming the repository', async () => {
    const seen: string[] = []
    const probe: Probe = async argv => {
      if (argv[1] === 'api' && argv[2] === 'user') return '{"login":"agent-bot","id":7}'
      const remote = argv[2]!.replace(/^repos\//, '')
      seen.push(remote)
      return JSON.stringify({ name: remote, push: remote !== B })
    }
    const machine = testMachine({ stateDir: mkdtempSync(join(tmpdir(), 'multi-deploy-')) })
    try {
      await expect(resolveDeployment(machine, { repositories: [{ name: A }, { name: B }, { name: C }], cli: process.execPath }, probe, process.env.PATH))
        .rejects.toMatchObject({ code: 'repositoryReadOnly', values: { repository: B, account: 'agent-bot' } })
      expect(seen).toEqual([A, B])
      const ok = await resolveDeployment(testMachine({ stateDir: machine.stateDir }), { repositories: [{ name: A }, { name: C }], cli: process.execPath },
        async argv => argv[2] === 'user' ? '{"login":"agent-bot","id":7}' : JSON.stringify({ name: argv[2]!.replace(/^repos\//, ''), push: true }), process.env.PATH)
      expect(ok).toMatchObject({ repository: A, repositories: [A, C], github: { login: 'agent-bot' } })
    } finally { rmSync(machine.stateDir, { recursive: true, force: true }) }
  })
  it('keeps resolveDeployment local-only when no GitHub Source is enabled and reads old single-repository configs', async () => {
    const machine = machineOf(Config({ stateDir: mkdtempSync(join(tmpdir(), 'multi-local-')) }))
    try {
      const local = await resolveDeployment(machine, undefined, async () => { throw new Error('must not probe') }, '', { localOnly: true })
      expect(local).toMatchObject({ repository: '', repositories: [], github: { cli: '', login: 'dsh-superagent' } })
      const single = await resolveDeployment(machine, { repository: A, cli: process.execPath },
        async argv => argv[2] === 'user' ? '{"login":"agent-bot","id":7}' : JSON.stringify({ name: A, push: true }), process.env.PATH)
      expect(single).toMatchObject({ repository: A, repositories: [A] })
    } finally { rmSync(machine.stateDir, { recursive: true, force: true }) }
  })
})

describe('GitHub multi-repository Commands and identities', () => {
  const deployment = testDeployment({ repository: A, repositories: [A, B, C] })
  const commands = () => new Commands(() => deployment, {}, new AbortController().signal)
  it('scopes api and pages to each configured repository while keeping the primary object identity', async () => {
    const base = commands()
    const run = vi.spyOn(base, 'run').mockResolvedValue('{}')
    const scoped = base.withRepository(B)
    expect(scoped).not.toBe(base)
    expect(base.withRepository(A)).toBe(base)
    expect(base.withRepository(A.toUpperCase())).toBe(base)
    await base.api(z.unknown(), 'issues/1')
    expect(run).toHaveBeenLastCalledWith('/bin/false', ['api', `repos/${A}/issues/1`])
    expect((scoped as unknown as { withSignal: (s: AbortSignal) => Commands }).withSignal(new AbortController().signal).repository).toBe(B)
    // The scoped instance's own run is not the base spy; inspect its produced argv through a prototype spy too.
    const proto = vi.spyOn(Commands.prototype, 'run').mockResolvedValue('[[{"id":1}]]')
    await scoped.pages(z.looseObject({ id: z.number() }), 'issues/1/comments')
    expect(proto).toHaveBeenCalledWith('/bin/false', ['api', `repos/${B}/issues/1/comments`, '--paginate', '--slurp'])
    expect(base.repository).toBe(A)
    expect(() => base.withRepository(OTHER)).toThrow('configured repositories')
    await expect(base.api(z.unknown(), '../other/issues')).rejects.toThrow('configured repository')
  })
  it('allows only the account notifications endpoint outside a repository scope', async () => {
    const value = commands()
    const run = vi.spyOn(value, 'run').mockResolvedValue('HTTP/2.0 200 OK\r\n\r\n[]')
    expect(await value.notifications('notifications?all=true&per_page=50', '--include')).toContain('200 OK')
    expect(run).toHaveBeenLastCalledWith('/bin/false', ['api', 'notifications?all=true&per_page=50', '--include'])
    await expect(value.notifications('repos/other/x')).rejects.toThrow('configured repository')
    await expect(value.notifications('../notifications')).rejects.toThrow('configured repository')
  })
  it('creates repository-qualified thread keys, trigger IDs, channels and address results; primary stays legacy', () => {
    const a = issueTrigger(issue(A, 1), AGENT, A, A)
    const b = issueTrigger(issue(B, 1), AGENT, B, A)
    expect(a.id).toBe(key('github-issue', '1'))
    expect(a.threads).toEqual([{ source: 'github', id: '1' }])
    expect(a.channel).toEqual({ source: 'github', thread: 'github:1', address: { number: '1', url: `https://github.com/${A}/issues/1`, repository: A } })
    expect(a.meta).toMatchObject({ repository: A, number: 1 })
    expect(b.id).toBe(key('github-issue', B, '1'))
    expect(b.id).not.toBe(a.id)
    expect(b.threads).toEqual([{ source: 'github', id: `${B}:1` }])
    expect(b.channel).toEqual({ source: 'github', thread: `github:${B}:1`, address: { number: '1', url: `https://github.com/${B}/issues/1`, repository: B } })
    expect(b.meta).toMatchObject({ repository: B, number: 1 })
    const pa = pullTrigger(pr(A, 2), AGENT, A, A)
    const pb = pullTrigger(pr(B, 2), AGENT, B, A)
    expect(pa.id).toBe(key('github-issue', '2'))
    expect(pb.id).toBe(key('github-issue', B, '2'))
    expect(pa.meta.kind).toBe('pull')
    expect(parseGithubThread('github:12', A)).toEqual({ repository: A, number: 12 })
    expect(parseGithubThread(`github:${B}:12`, A)).toEqual({ repository: B, number: 12 })
    expect(parseGithubThread('github:ci:main', A)).toEqual({ repository: A, ci: true, branch: 'main' })
    expect(parseGithubThread(`github:${B}:ci:main`, A)).toEqual({ repository: B, ci: true, branch: 'main' })
    expect(githubThreadId(B, A, 7)).toBe(`${B}:7`)
    expect(githubThreadKey(B, A, 7)).toBe(`github:${B}:7`)
    expect(githubAddress(`https://github.com/${B}/pull/1#discussion_r5`, [A, B])).toEqual({ repository: B, number: 1, pr: true, discussion: 5 })
    expect(githubAddress(`https://github.com/${OTHER}/issues/1`, [A, B])).toBeUndefined()
    expect(githubState.cursor(A, A, 5)).toBe(KV.github.cursor(5))
    expect(githubState.cursor(B, A, 5)).toBe(KV.github.cursor(`${B}:5`))
    expect(githubState.stream(A, A, 'issues')).toBe(KV.github.stream('issues'))
    expect(githubState.stream(B, A, 'issues')).toBe(KV.github.stream(`${B}:issues`))
    expect(githubState.ci(A, A, 5)).toBe(KV.github.ci(5))
    expect(githubState.ci(B, A, 5)).toBe(KV.github.ci(`${B}:5`))
    expect(githubState.branchCi(A, A)).toBe(KV.github.branchCi)
    expect(githubState.branchCi(B, A)).toBe(KV.github.branchCiByRepo(B))
    expect(githubState.retry(A, A, 5)).toBe('5')
    expect(githubState.retry(B, A, 5)).toBe(`${B}#5`)
  })
  it('finds bare numbers in primary and URLs/qualified forms in their configured repository', () => {
    const find = githubKind.find!
    expect(find('#12', deployment)).toEqual({ threads: ['github:12'], terms: [] })
    expect(find(`https://github.com/${A}/pull/7#issuecomment-3`, deployment)).toEqual({ threads: ['github:7'], terms: [] })
    expect(find(`https://github.com/${B}/issues/7`, deployment)).toEqual({ threads: [`github:${B}:7`], terms: [] })
    expect(find(`${B}#7`, deployment)).toEqual({ threads: [`github:${B}:7`], terms: [] })
    expect(find(`https://github.com/${OTHER}/issues/7`, deployment)).toEqual({ threads: [], terms: [] })
    // Without a deployment (legacy callers/tests), URLs keep the old bare-number behaviour.
    expect(find(`https://github.com/${B}/pull/7`)).toEqual({ threads: ['github:7'], terms: [] })
  })
  it('injects the origin trigger repository into the worker environment and pins it on execution', () => {
    const config = githubKind.schema.parse({ repositories: [{ name: A }, { name: B }] })
    const triggerB = issueTrigger(issue(B, 1), AGENT, B, A)
    const values = (trigger?: Trigger) => githubKind.environment!.values({ deployment, config, ...(trigger ? { trigger } : {}) })
    expect(values(triggerB).DSH_SUPERAGENT_GITHUB_REPOSITORY).toBe(B)
    expect(values(issueTrigger(issue(A, 1), AGENT, A, A)).DSH_SUPERAGENT_GITHUB_REPOSITORY).toBe(A)
    expect(values({ ...triggerB, source: 'feishu', meta: {} }).DSH_SUPERAGENT_GITHUB_REPOSITORY).toBe(A)
    expect(values()).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: A, DSH_SUPERAGENT_GITHUB_ACCOUNT: 'agent-bot' })
    const ticket = { id: 'ticket-1', title: 'Fix', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
      channels: [], assignments: [], inputs: [], undelivered: [], origin: { triggerId: triggerB.id, triggerIds: [triggerB.id] }, createdAt: '', updatedAt: '' } as never
    const execution = ticketExecution(ticket, { kind: 'accept', title: 'Fix', scope: 'x', reason: 'r', name: 'fix' } as never,
      SettingsSchema.parse({}), '/tmp/state', B)
    expect(execution.repository).toBe(B)
  })
})

describe('GitHub multi-repository polling, replies and PR binding', () => {
  it('pulls account notifications once, keeps configured repositories and namespaces threads and cursors per repository', async () => {
    const h = setup()
    try {
      const notifications = [notification(A, 1), notification(B, 1), notification(C, 2), notification(OTHER, 1)]
      const commands: string[] = []
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const api = args[1]!
        commands.push(api)
        if (api.startsWith('notifications?')) {
          if (args.includes('--include')) return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(notifications)}`
          return JSON.stringify([notifications])
        }
        const match = /^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(api)
        if (!match) throw new Error(`unexpected ${api}`)
        const [, repository, rest] = match
        const path = rest!.split('?')[0]!
        if (/^issues\/\d+$/.test(path)) return json(issue(repository!, Number(path.split('/')[1])), args)
        if (/^issues\/\d+\/comments$/.test(path)) return json([], args)
        return json([], args)
      })
      await pollRound(h.ctx)
      const triggers = h.receive.mock.calls.map(([trigger]) => trigger)
      expect(triggers).toHaveLength(3)
      const a = triggers.find(trigger => trigger.meta.repository === A && trigger.meta.number === 1)!
      const b = triggers.find(trigger => trigger.meta.repository === B)!
      const c = triggers.find(trigger => trigger.meta.repository === C)!
      expect(a).toMatchObject({ id: key('github-issue', '1'), threads: [{ source: 'github', id: '1' }], channel: { address: { repository: A } } })
      expect(b).toMatchObject({ id: key('github-issue', B, '1'), threads: [{ source: 'github', id: `${B}:1` }], channel: { address: { repository: B } } })
      expect(c).toMatchObject({ id: key('github-issue', C, '2'), threads: [{ source: 'github', id: `${C}:2` }], channel: { address: { repository: C } } })
      expect(triggers.some(trigger => trigger.channel?.address.repository === OTHER)).toBe(false)
      expect(commands.filter(api => api.startsWith('notifications'))).toHaveLength(1)
      expect(commands.filter(api => api.includes(OTHER))).toEqual([])
      expect(h.store.get('github-cursor:1')).toBeDefined()
      expect(h.store.get(`github-cursor:${B}:1`)).toBeDefined()
      expect(h.store.get(`github-cursor:${C}:2`)).toBeDefined()
      expect(h.store.get('github-retry')).toEqual({})
      expect(h.store.threads.get('github:1')?.meta.title).toBe('Issue 1')
      expect(h.store.threads.get(`github:${B}:1`)?.meta.title).toBe('Issue 1')
      expect(h.store.threads.get(`github:${C}:2`)?.meta.title).toBe('Issue 2')
      // The same number exists in two repositories as two distinct threads.
      expect(h.store.threads.get('github:1')?.key).not.toBe(h.store.threads.get(`github:${B}:1`)?.key)
    } finally { h.close() }
  })
  it('keeps failed notification retries keyed per repository and still takes in the other repository', async () => {
    const h = setup()
    try {
      h.store.set('github-since', at(1))
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const api = args[1]!
        if (api.startsWith('notifications')) return `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify([notification(A, 5), notification(B, 5)])}`
        if (api === `repos/${A}/issues/5`) return json(issue(A, 5), args)
        if (api === `repos/${B}/issues/5`) throw new CliError('gh: Not Found (HTTP 404)', 404, 1)
        return json([], args)
      })
      await expect(pollRound(h.ctx)).rejects.toThrow(`${B}#5`)
      const triggers = h.receive.mock.calls.map(([trigger]) => trigger)
      expect(triggers.map(trigger => [trigger.meta.repository, trigger.meta.number])).toEqual([[A, 5]])
      expect(h.store.get('github-cursor:5')).toBeDefined()
      expect(h.store.get(`github-cursor:${B}:5`)).toBeUndefined()
      expect(h.store.get('github-retry')).toEqual({ [`${B}#5`]: expect.objectContaining({ pr: false, attempts: 1, failedAt: expect.any(String) }) })
    } finally { h.close() }
  })
  it('polls configured repository streams for every repository and namespaces their state keys', async () => {
    const h = setup({ observeIssues: true })
    try {
      const commands: string[] = []
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const api = args[1]!
        commands.push(api)
        if (api.startsWith('notifications')) return `HTTP/2.0 200 OK\r\n\r\n[]`
        if (/\/issues\?/.test(api)) return `HTTP/2.0 200 OK\r\n\r\n[]`
        return json([], args)
      })
      await pollRound(h.ctx)
      for (const repository of [A, B, C]) {
        expect(commands.some(api => api.startsWith(`repos/${repository}/issues?`))).toBe(true)
      }
      expect(commands.some(api => api.includes('/issues/comments?'))).toBe(false)
      expect(h.store.get('github-stream:issues')).toBeDefined()
      expect(h.store.get(`github-stream:${B}:issues`)).toBeDefined()
      expect(h.store.get(`github-stream:${C}:issues`)).toBeDefined()
      expect(h.store.get('github-stream:comments')).toBeUndefined()
      // Turning the global switch off removes every repository's stream cursor.
      h.store.saveSettings(settingsFor({ observeIssues: false }))
      await pollRound(h.ctx)
      expect(h.store.get('github-stream:issues')).toBeUndefined()
      expect(h.store.get(`github-stream:${B}:issues`)).toBeUndefined()
      expect(h.store.get(`github-stream:${C}:issues`)).toBeUndefined()
    } finally { h.close() }
  })
  it('keeps default-branch CI state and threads separate when two repositories share the branch name main', async () => {
    const h = setup({ observeCi: true })
    try {
      let failing = false
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const api = args[1]!
        if (api.startsWith('notifications')) return `HTTP/2.0 200 OK\r\n\r\n[]`
        const match = /^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(api)
        if (!match) throw new Error(`unexpected ${api}`)
        const repository = match[1]!
        const path = (match[2] ?? '').split('?')[0]!
        if (path === '') return JSON.stringify({ default_branch: 'main' })
        if (path === 'commits/main') return JSON.stringify({ sha: `sha-${repository.split('/')[1]}` })
        if (path.endsWith('/check-runs')) return json({ check_runs: failing ? [{ name: 'lint', status: 'completed', conclusion: 'failure' }] : [] }, args)
        if (path.endsWith('/statuses')) return json([], args)
        return json([], args)
      })
      await pollRound(h.ctx)
      expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.repository)).toEqual([])
      expect(h.store.get('github-branch-ci')).toMatchObject({ branch: 'main', failures: [], revision: 0 })
      expect(h.store.get(`github-branch-ci:${B}`)).toMatchObject({ branch: 'main', failures: [], revision: 0 })
      failing = true
      await pollRound(h.ctx)
      const triggers = h.receive.mock.calls.map(([trigger]) => trigger)
      expect(triggers.map(trigger => [trigger.meta.repository, trigger.threads[0]!.id])).toEqual([[A, 'ci:main'], [B, `${B}:ci:main`], [C, `${C}:ci:main`]])
      expect(triggers[0]).toMatchObject({ meta: { ci: true, branch: 'main', revision: 1, repository: A } })
      expect(triggers[1]).toMatchObject({ meta: { ci: true, branch: 'main', revision: 1, repository: B } })
      expect(h.store.get('github-branch-ci')).toMatchObject({ failures: ['lint'], revision: 1 })
      expect(h.store.get(`github-branch-ci:${B}`)).toMatchObject({ failures: ['lint'], revision: 1 })
      expect(h.store.threads.get('github:ci:main')).toBeDefined()
      expect(h.store.threads.get(`github:${B}:ci:main`)).toBeDefined()
      expect(h.store.threads.get('github:ci:main')).not.toBe(h.store.threads.get(`github:${B}:ci:main`))
    } finally { h.close() }
  })
  it('routes a reply and link for channel addresses with a secondary repository without touching primary', async () => {
    const deployment = testDeployment({ repository: A, repositories: [A, B, C] })
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    const calls: string[][] = []
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      calls.push(args)
      if (args.includes('--slurp')) return JSON.stringify([[]])
      if (args.includes('--include')) return 'HTTP/2.0 200 OK\r\n\r\n[]'
      return '{}'
    })
    const sent = await sendGithub({ commands }, { id: 'reply-b', channel: githubChannel(1, undefined, B, A), text: 'Done', kind: 'reply' })
    expect(sent).toBe('sent')
    expect(calls.every(args => args[1]!.startsWith(`repos/${B}/`))).toBe(true)
    expect(calls.map(args => args[1])).toEqual([`repos/${B}/issues/1/comments`, `repos/${B}/issues/1/comments`])
    const link = githubLink({ number: '1', repository: B }, { repository: A, repositories: [A, B, C] })
    expect(link.url).toBe(`https://github.com/${B}/issues/1`)
    // A thread key without address.repository still resolves its repository for replies.
    const threadOnly = { source: 'github', thread: `github:${B}:2`, address: { number: '2' } }
    calls.length = 0
    expect(await sendGithub({ commands }, { id: 'reply-thread', channel: threadOnly, text: 'Done', kind: 'reply' })).toBe('sent')
    expect(calls.every(args => args[1]!.startsWith(`repos/${B}/`))).toBe(true)
  })
  it('polls a secondary repository ticket PR and its CI with namespaced state, reading the PR once per round', async () => {
    const h = setup()
    try {
      const trigger = issueTrigger(issue(B, 7), AGENT, B, A)
      h.store.triggers.save(trigger)
      h.store.tickets.save({ id: 'tB', title: 'B PR', decisionId: 'dB', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
        channels: [], assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
        execution: { name: 'fix-shared', directory: '/w/B', assignment: '', repository: B }, origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
        follows: [{ thread: `github:${B}:7`, own: true }] })
      h.store.threads.save({ key: `github:${B}:7`, ref: { source: 'github', id: `${B}:7` }, createdAt: at(1), lastAt: at(0),
        subscriptions: ['tB'], correlated: [], pending: [], meta: { number: 7, isPr: true, title: 'PR 7' } })
      let failing = false
      const pulls: string[] = []
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const api = args[1]!
        if (api.startsWith('notifications')) return `HTTP/2.0 200 OK\r\n\r\n[]`
        const match = /^repos\/([^/]+\/[^/]+)\/(.*)$/.exec(api)
        if (!match) throw new Error(`unexpected ${api}`)
        const repository = match[1]!
        const path = match[2]!.split('?')[0]!
        if (repository !== B) throw new Error(`unexpected repository ${repository}`)
        if (path === 'pulls/7') { pulls.push(path); return json(pr(B, 7), args) }
        if (path === 'pulls/7/checks') return json({}, args)
        if (path.endsWith('/check-runs')) return json({ check_runs: failing ? [{ name: 'lint', status: 'completed', conclusion: 'failure' }] : [] }, args)
        if (path.endsWith('/statuses') || /\/comments$|\/reviews$/.test(path)) return json([], args)
        return json([], args)
      })
      await pollRound(h.ctx)
      expect(pulls).toEqual(['pulls/7'])
      expect(h.store.get(`github-ci:${B}:7`)).toMatchObject({ revision: 0 })
      expect(h.store.get('github-ci:7')).toBeUndefined()
      expect(h.receive.mock.calls.map(([trigger]) => trigger)).toEqual([])
      failing = true
      h.store.tickets.save({ ...h.store.tickets.get('tB')!, follows: [{ thread: `github:${B}:7`, own: true }] })
      await pollRound(h.ctx)
      expect(pulls).toEqual(['pulls/7', 'pulls/7'])
      const triggers = h.receive.mock.calls.map(([trigger]) => trigger)
      expect(triggers).toHaveLength(1)
      expect(triggers[0]).toMatchObject({ meta: { ci: true, revision: 1, repository: B, number: 7 }, threads: [{ source: 'github', id: `${B}:7` }], channel: { address: { repository: B } } })
      expect(h.store.get(`github-ci:${B}:7`)).toMatchObject({ revision: 1 })
      expect(h.store.get('github-ci:7')).toBeUndefined()
      expect(h.store.threads.get(`github:${B}:7`)?.meta.facts).toMatchObject({ ci: { value: '1' } })
    } finally { h.close() }
  })
  it('binds PRs by repository, not by number or branch suffix alone', async () => {
    const h = setup()
    try {
      const triggerA = issueTrigger(issue(A, 1), AGENT, A, A)
      const triggerB = issueTrigger(issue(B, 1), AGENT, B, A)
      h.store.triggers.save(triggerA); h.store.triggers.save(triggerB)
      const execution = (repository: string) => ({ name: 'fix-shared', directory: `/w/${repository}`, assignment: '', repository })
      h.store.tickets.save({ id: 'tA', title: 'A', decisionId: 'dA', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
        channels: [], assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '', execution: execution(A), origin: { triggerId: triggerA.id, triggerIds: [triggerA.id] } })
      h.store.tickets.save({ id: 'tB', title: 'B', decisionId: 'dB', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
        channels: [], assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '', execution: execution(B), origin: { triggerId: triggerB.id, triggerIds: [triggerB.id] } })
      // Same branch suffix and same PR number in two repositories: each ticket binds only its own repository's PR.
      const prA = { ...pr(A, 1), repository: A } as Pull
      const prB = { ...pr(B, 1), repository: B } as Pull
      expect(claimPull(h.ctx, 'tA', prB)).toMatch(/repository/)
      expect(h.store.tickets.get('tA')?.follows).toBeUndefined()
      expect(claimPull(h.ctx, 'tA', prA)).toBeUndefined()
      expect(claimPull(h.ctx, 'tB', prB)).toBeUndefined()
      expect(h.store.tickets.get('tA')?.follows).toEqual([{ thread: 'github:1', own: true }])
      expect(h.store.tickets.get('tB')?.follows).toEqual([{ thread: `github:${B}:1`, own: true }])
      // Auto-observation of an open agent PR only considers tickets in the PR's repository.
      h.store.tickets.save({ id: 'tC', title: 'C', decisionId: 'dC', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
        channels: [], assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '', execution: execution(C), origin: { triggerId: 'missing', triggerIds: [] } })
      h.store.tickets.save({ ...h.store.tickets.get('tA')!, ended: undefined })
      h.store.tickets.save({ ...h.store.tickets.get('tB')!, ended: undefined })
      h.store.tickets.save({ ...h.store.tickets.get('tC')!, ended: undefined })
      // Clear existing follows so only observation can bind.
      h.store.tickets.save({ ...h.store.tickets.get('tA')!, follows: undefined })
      h.store.tickets.save({ ...h.store.tickets.get('tB')!, follows: undefined })
      h.store.tickets.save({ ...h.store.tickets.get('tC')!, follows: undefined })
      await observePull(h.ctx, { ...prB, number: 9, repository: B } as Pull)
      expect(h.store.tickets.get('tB')?.follows).toEqual([{ thread: `github:${B}:9`, own: true }])
      expect(h.store.tickets.get('tA')?.follows).toBeUndefined()
      expect(h.store.tickets.get('tC')?.follows).toBeUndefined()
      // Ending a secondary repository's PR produces a notice URL for that repository.
      h.store.tickets.save({ ...h.store.tickets.get('tB')!, channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } }] })
      await observePull(h.ctx, { ...prB, number: 9, repository: B, state: 'closed', merged: true, merged_at: at(0) } as Pull)
      const ended = h.store.tickets.get('tB')!
      expect(ended.ended?.outcome).toBe('merged')
      expect(pullEndNotices(ended, '修一下', A)[0]?.text).toContain(`https://github.com/${B}/pull/9`)
    } finally { h.close() }
  })
})
