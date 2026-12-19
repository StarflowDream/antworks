/**
 * P4b read-only transcript: the management route and projection over `ctx.sessionPersistence`. Covers Session
 * ownership (dispatcher / Ticket worker only, never the front window or arbitrary ids), explicit malformed/absent/
 * unreadable failures, paging over the raw event log with a bounded limit, default summary redaction versus the
 * explicit `full=1` read, tool-name resolution across pages, and the read-only persistence call sequence.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseTranscriptQuery, readTranscript, redactSecrets, TranscriptError, TRANSCRIPT_DEFAULT_LIMIT, TRANSCRIPT_MAX_LIMIT,
  TRANSCRIPT_SUMMARY_CHARS } from '../src/app/transcript.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks() })

const named = (name: string, message = name): Error => { const error = new Error(message); error.name = name; return error }
const at = (seq: number): number => Date.parse('2026-12-20T00:00:00Z') + seq * 1000
const user = (seq: number, text: string[]) => ({ seq, time: at(seq), type: 'user/message',
  data: { role: 'user', id: `u${seq}`, content: text.map(item => ({ type: 'text', text: item })), source: { kind: 'user' } } })
const assistant = (seq: number, content: unknown[], extra: Record<string, unknown> = {}) => ({ seq, time: at(seq), type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', id: `a${seq}`, content, source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [], ...extra } })
const toolCall = (seq: number, callId: string, name: string, args: string) => ({ seq, time: at(seq), type: 'tool/call',
  data: { turn: 1, step: 1, callId, name, arguments: args } })
const toolResult = (seq: number, callId: string, text: string[], isError = false) => ({ seq, time: at(seq), type: 'tool/result',
  data: { turn: 1, step: 1, message: { role: 'tool', id: `r${seq}`, toolCallId: callId, isError,
    content: text.map(item => ({ type: 'text', text: item })), source: { kind: 'tool', callId } } } })
const status = (seq: number, type: 'turn/start' | 'turn/end' | 'step/start' | 'step/end') => ({ seq, time: at(seq), type, data: { turn: 1, step: 1 } })

const GH_TOKEN = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const SK_TOKEN = 'sk-supersecret123456'
const DB_SECRET = 'Hunter2Secret'
const LONG_TEXT = `请检查 token=${GH_TOKEN} 并继续 ${'x'.repeat(TRANSCRIPT_SUMMARY_CHARS * 2)}`
const TOOL_ARGS = `{"path":"src/config.ts","api_key":"${SK_TOKEN}"}`
const TOOL_OUTPUT = `配置内容: db password=${DB_SECRET}`
const EVENTS = [
  status(0, 'turn/start'),
  user(1, [LONG_TEXT]),
  assistant(2, [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: '我先读取配置。' },
    { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: TOOL_ARGS }]),
  toolCall(3, 'call-1', 'read_file', TOOL_ARGS),
  toolResult(4, 'call-1', [TOOL_OUTPUT]),
  status(5, 'turn/end'),
  user(6, ['第二页的消息']),
]

describe('transcript query parsing and redaction', () => {
  it('parses defaults, clamps limit, and rejects malformed after/limit/full explicitly', () => {
    expect(parseTranscriptQuery({})).toEqual({ after: 0, limit: TRANSCRIPT_DEFAULT_LIMIT, full: false })
    expect(parseTranscriptQuery({ after: '2', limit: '7', full: '1' })).toEqual({ after: 2, limit: 7, full: true })
    expect(parseTranscriptQuery({ limit: String(TRANSCRIPT_MAX_LIMIT + 500) }).limit).toBe(TRANSCRIPT_MAX_LIMIT)
    expect(parseTranscriptQuery({ full: '0' }).full).toBe(false)
    const refused = (query: Record<string, string>) => {
      try { parseTranscriptQuery(query); return undefined } catch (error) { return error instanceof TranscriptError ? error : undefined }
    }
    expect(refused({ after: 'x' })).toMatchObject({ status: 400, code: 'invalid_query' })
    expect(refused({ after: '-1' })).toMatchObject({ status: 400, code: 'invalid_query' })
    expect(refused({ limit: '0' })).toMatchObject({ status: 400, code: 'invalid_query' })
    expect(refused({ limit: '1.5' })).toMatchObject({ status: 400, code: 'invalid_query' })
    expect(refused({ full: 'true' })).toMatchObject({ status: 400, code: 'invalid_query' })
    expect(refused({ after: '999999999999999999999' })).toMatchObject({ status: 400, code: 'invalid_query' })
  })

  it('masks common credentials in summaries and never marks masked text as truncated', () => {
    const masked = redactSecrets(`Bearer abcdefghijklmnop token=supersecret ${SK_TOKEN} ${GH_TOKEN} https://user:pass@example.com`)
    expect(masked).not.toContain('abcdefghijklmnop')
    expect(masked).not.toContain('supersecret')
    expect(masked).not.toContain(SK_TOKEN)
    expect(masked).not.toContain(GH_TOKEN)
    expect(masked).not.toContain('user:pass')
    expect(masked).toContain('[redacted]')
  })
})

describe('GET sessions/:id/transcript', () => {
  it('returns only whitelisted summary fields by default and full text only when full=1 is explicit', async () => {
    h = await startRuntime()
    const sessionId = h.runtime.orchestratorSessionId
    h.transcripts.set(sessionId, EVENTS)
    const summary = await h.api('GET', `sessions/${sessionId}/transcript`)
    expect(summary.status).toBe(200)
    expect(summary.body).toMatchObject({ session_id: sessionId, owner: 'orchestrator', full: false, after: 0,
      limit: TRANSCRIPT_DEFAULT_LIMIT, next_after: 7, has_more: false, scanned: 7 })
    const entries = summary.body.entries as Record<string, unknown>[]
    expect(entries.map(entry => [entry.seq, entry.role, entry.kind])).toEqual([[1, 'user', 'message'], [2, 'assistant', 'message'],
      [3, 'assistant', 'tool-call'], [4, 'tool', 'tool-result'], [6, 'user', 'message']])
    // The default page carries summaries only: no complete text, no tool arguments, no tool output, no reasoning.
    const wire = JSON.stringify(summary.body)
    for (const secret of [GH_TOKEN, SK_TOKEN, DB_SECRET, 'PRIVATE_REASONING', 'api_key', 'src/config.ts', 'PRIVATE_REASONING']) {
      expect(wire, secret).not.toContain(secret)
    }
    expect(entries[0]).toMatchObject({ role: 'user', summary: expect.stringContaining('[redacted]'), truncated: true, chars: LONG_TEXT.length })
    expect(String(entries[0]!.summary).length).toBeLessThanOrEqual(TRANSCRIPT_SUMMARY_CHARS + 1)
    expect(entries[0]).not.toHaveProperty('full')
    expect(entries[1]).toMatchObject({ role: 'assistant', summary: '我先读取配置。', tool_names: ['read_file'], truncated: false })
    expect(entries[1]).not.toHaveProperty('full')
    expect(entries[2]).toMatchObject({ role: 'assistant', kind: 'tool-call', tool: 'read_file', call_id: 'call-1', summary: '',
      truncated: true, chars: TOOL_ARGS.length })
    expect(entries[2]).not.toHaveProperty('full')
    expect(entries[3]).toMatchObject({ role: 'tool', kind: 'tool-result', tool: 'read_file', call_id: 'call-1', status: 'ok', summary: '',
      truncated: true, chars: TOOL_OUTPUT.length })
    expect(entries[3]).not.toHaveProperty('full')
    expect(entries[4]).toMatchObject({ summary: '第二页的消息', truncated: false })

    // The explicit second operation returns the complete whitelisted text, including tool arguments/output.
    const full = await h.api('GET', `sessions/${sessionId}/transcript?full=1`)
    expect(full.status).toBe(200)
    const fullEntries = full.body.entries as Record<string, unknown>[]
    expect(full.body.full).toBe(true)
    expect(fullEntries[0]).toMatchObject({ full: LONG_TEXT })
    expect(fullEntries[1]).toMatchObject({ full: '我先读取配置。', tool_names: ['read_file'] })
    expect(JSON.stringify(fullEntries[1])).not.toContain('PRIVATE_REASONING')
    expect(fullEntries[2]).toMatchObject({ full: TOOL_ARGS })
    expect(fullEntries[3]).toMatchObject({ full: TOOL_OUTPUT })
    // Raw event types outside the whitelist never become entries, and raw event fields such as `stream`/`source` never leak.
    expect(wire).not.toContain('"stream"')
    expect(wire).not.toContain('"source"')
  })

  it('pages over the raw event log with next_after and a hard limit cap', async () => {
    h = await startRuntime()
    const sessionId = h.runtime.orchestratorSessionId
    h.transcripts.set(sessionId, EVENTS)
    const page1 = await h.api('GET', `sessions/${sessionId}/transcript?limit=2`)
    expect(page1.body).toMatchObject({ limit: 2, after: 0, next_after: 2, has_more: true, scanned: 2 })
    expect((page1.body.entries as { seq: number }[]).map(entry => entry.seq)).toEqual([1])
    const page2 = await h.api('GET', `sessions/${sessionId}/transcript?after=2&limit=2`)
    expect(page2.body).toMatchObject({ limit: 2, after: 2, next_after: 4, has_more: true, scanned: 2 })
    expect((page2.body.entries as { seq: number }[]).map(entry => entry.seq)).toEqual([2, 3])
    const page3 = await h.api('GET', `sessions/${sessionId}/transcript?after=4&limit=2`)
    expect(page3.body).toMatchObject({ next_after: 6, has_more: true, scanned: 2 })
    expect((page3.body.entries as { seq: number }[]).map(entry => entry.seq)).toEqual([4])
    const page4 = await h.api('GET', `sessions/${sessionId}/transcript?after=6&limit=2`)
    expect(page4.body).toMatchObject({ next_after: 7, has_more: false, scanned: 1 })
    expect((page4.body.entries as { seq: number }[]).map(entry => entry.seq)).toEqual([6])
    const beyond = await h.api('GET', `sessions/${sessionId}/transcript?after=99&limit=2`)
    expect(beyond.body).toMatchObject({ after: 99, next_after: 99, has_more: false, scanned: 0, entries: [] })
    const capped = await h.api('GET', `sessions/${sessionId}/transcript?limit=99999`)
    expect(capped.body).toMatchObject({ limit: TRANSCRIPT_MAX_LIMIT })
  })

  it('allows a ticket worker Session (also after the ticket ended) and resolves a tool name from an earlier page', async () => {
    h = await startRuntime(undefined, { frontSessionId: 'session-front-task' })
    const accepted = await h.acceptedTicket(feishu('71', '@bot 读配置'))
    h.transcripts.set(accepted.sessionId, [toolCall(0, 'call-w', 'read_file', TOOL_ARGS), toolResult(1, 'call-w', [TOOL_OUTPUT]),
      assistant(2, [{ type: 'text', text: '完成' }])])
    const page = await h.api('GET', `sessions/${accepted.sessionId}/transcript?after=1&limit=1`)
    expect(page.status).toBe(200)
    expect(page.body).toMatchObject({ session_id: accepted.sessionId, owner: 'worker', ticket_id: accepted.ticket.id,
      after: 1, next_after: 2, has_more: true, scanned: 1 })
    expect(page.body.entries).toEqual([expect.objectContaining({ seq: 1, role: 'tool', kind: 'tool-result', tool: 'read_file', status: 'ok' })])
    // The reader looked back to the call's page only for the name, and only returned the requested result.
    const reader = h.readers.at(-1)!
    expect(reader.read.mock.calls[0]).toEqual([1, 2])
    expect(reader.read.mock.calls[1]).toEqual([0, 1])
    await h.runtime.taskService.stop({ ticket_id: accepted.ticket.id, command_id: 'stop-transcript', actor: 'panel' })
    const afterEnd = await h.api('GET', `sessions/${accepted.sessionId}/transcript?limit=10`)
    expect(afterEnd.status).toBe(200)
    expect((afterEnd.body.entries as { seq: number }[]).map(entry => entry.seq)).toEqual([0, 1, 2])
  })

  it('refuses arbitrary, front-window, malformed, and unknown Session ids without touching persistence', async () => {
    h = await startRuntime(undefined, { frontSessionId: 'session-front-task' })
    h.transcripts.set('session-front-task', EVENTS)
    h.transcripts.set('session-someone-else', EVENTS)
    const openCalls = () => h!.persistence.open.mock.calls.length
    const before = openCalls()
    const flushes = () => h!.persistence.flush.mock.calls.length
    const flushesBefore = flushes()
    for (const id of ['session-front-task', 'session-someone-else', 'worker-deadbeef']) {
      const response = await h.api('GET', `sessions/${id}/transcript`)
      expect(response.status, id).toBe(404)
      expect(response.body, id).toMatchObject({ code: 'session_not_found', error: expect.stringContaining('not a dispatcher or worker Session') })
    }
    expect(openCalls()).toBe(before)
    expect(flushes()).toBe(flushesBefore)
    for (const id of ['bad%20id', 'a'.repeat(202), 'worker%2Fdeadbeef', '-leading']) {
      const response = await h.api('GET', `sessions/${id}/transcript`)
      expect(response.status, id).toBe(400)
      expect(response.body, id).toMatchObject({ code: 'invalid_session_id' })
    }
    expect(openCalls()).toBe(before)
    // The route keeps the panel's same-origin check: no cross-origin/public access to a valid Session id.
    const sessionId = h.runtime.orchestratorSessionId
    h.transcripts.set(sessionId, EVENTS)
    const foreign = await h.api('GET', `sessions/${sessionId}/transcript`, undefined, { 'x-orchestrator-request': undefined })
    expect(foreign.status).toBe(403)
    const crossOrigin = await h.api('GET', `sessions/${sessionId}/transcript`, undefined, { origin: 'http://evil.example' })
    expect(crossOrigin.status).toBe(403)
    expect(openCalls()).toBe(before)
  })

  it('answers malformed queries explicitly and reports absent or unreadable logs as errors, never as empty pages', async () => {
    h = await startRuntime()
    const sessionId = h.runtime.orchestratorSessionId
    h.transcripts.set(sessionId, null)
    for (const [query, code] of [['?after=x', 'invalid_query'], ['?limit=0', 'invalid_query'], ['?full=2', 'invalid_query']] as const) {
      const bad = await h.api('GET', `sessions/${sessionId}/transcript${query}`)
      expect(bad.status, query).toBe(400)
      expect(bad.body, query).toMatchObject({ code })
    }
    expect(h.persistence.open).not.toHaveBeenCalled()
    // An absent persisted log is an explicit 404, not an empty transcript.
    const absent = await h.api('GET', `sessions/${sessionId}/transcript`)
    expect(absent.status).toBe(404)
    expect(absent.body).toMatchObject({ code: 'transcript_not_found' })
    // An unsupported or corrupt stored log is an explicit 409 with the refusal text.
    h.persistence.open.mockRejectedValueOnce(named('SessionFormatUnsupportedError', 'session format version 99 is newer than this build'))
    const format = await h.api('GET', `sessions/${sessionId}/transcript`)
    expect(format.status).toBe(409)
    expect(format.body).toMatchObject({ code: 'transcript_unreadable', error: expect.stringContaining('format version 99') })
    h.transcripts.set(sessionId, EVENTS)
    const close = vi.fn(async () => {})
    const failing = { id: sessionId, access: 'read', read: vi.fn(async () => { throw named('SessionPersistenceCorruptionError', 'bad record') }),
      close, append: vi.fn(async () => {}), flush: vi.fn(async () => {}), [Symbol.asyncDispose]: async () => { await close() } }
    h.persistence.open.mockResolvedValueOnce(failing)
    const corrupt = await h.api('GET', `sessions/${sessionId}/transcript`)
    expect(corrupt.status).toBe(409)
    expect(corrupt.body).toMatchObject({ code: 'transcript_unreadable', error: expect.stringContaining('bad record') })
    expect(close).toHaveBeenCalledTimes(1)
    // A failed durability barrier is reported before opening any handle.
    const opens = h.persistence.open.mock.calls.length
    h.persistence.flush.mockRejectedValueOnce(new Error('flush timed out'))
    const unavailable = await h.api('GET', `sessions/${sessionId}/transcript`)
    expect(unavailable.status).toBe(503)
    expect(unavailable.body).toMatchObject({ code: 'transcript_unavailable', error: expect.stringContaining('flush timed out') })
    expect(h.persistence.open.mock.calls.length).toBe(opens)
  })

  it('uses only the read-only persistence seam: flush first, open(read), paginated read, close; never append or handle flush', async () => {
    h = await startRuntime()
    const sessionId = h.runtime.orchestratorSessionId
    h.transcripts.set(sessionId, EVENTS)
    h.persistence.flush.mockClear(); h.persistence.open.mockClear()
    const page = await readTranscript({ store: h.runtime.store, orchestratorSessionId: sessionId,
      sessionPersistence: h.persistence as never }, { sessionId, after: 0, limit: 5, full: false })
    expect(page.entries.length).toBeGreaterThan(0)
    expect(h.persistence.flush).toHaveBeenCalledTimes(1)
    expect(h.persistence.open).toHaveBeenCalledTimes(1)
    expect(h.persistence.open).toHaveBeenCalledWith(sessionId, 'read')
    expect(h.persistence.flush.mock.invocationCallOrder[0]!).toBeLessThan(h.persistence.open.mock.invocationCallOrder[0]!)
    const reader = h.readers.at(-1)!
    expect(reader.access).toBe('read')
    expect(reader.read).toHaveBeenCalledWith(0, 6)
    expect(reader.append).not.toHaveBeenCalled()
    expect(reader.flush).not.toHaveBeenCalled()
    expect(reader.close).toHaveBeenCalledTimes(1)
  })
})
