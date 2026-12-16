import { describe, expect, it } from 'vitest'
import { pickMasterSessionId } from '../src/app/master-session.ts'

const fallback = 'orchestrator-abc123'

describe('pickMasterSessionId', () => {
  it('keeps the generated orchestrator id when nothing is configured', () => {
    expect(pickMasterSessionId({ fallback })).toEqual({ id: fallback, adoptExisting: false })
  })

  it('uses a configured existing window id and marks it adopted', () => {
    expect(pickMasterSessionId({ fallback, configured: 'session-existing-window' }))
      .toEqual({ id: 'session-existing-window', adoptExisting: true })
  })

  it('lets config win over env and stored; env wins over stored', () => {
    expect(pickMasterSessionId({ fallback, configured: 'session-config', env: 'session-env', stored: 'session-stored' }))
      .toEqual({ id: 'session-config', adoptExisting: true })
    expect(pickMasterSessionId({ fallback, env: 'session-env', stored: 'session-stored' }))
      .toEqual({ id: 'session-env', adoptExisting: true })
    expect(pickMasterSessionId({ fallback, stored: 'session-stored' }))
      .toEqual({ id: 'session-stored', adoptExisting: true })
  })

  it('trims whitespace and ignores blank overrides', () => {
    expect(pickMasterSessionId({ fallback, configured: '  session-trim  ', env: '   ' }))
      .toEqual({ id: 'session-trim', adoptExisting: true })
    expect(pickMasterSessionId({ fallback, configured: '   ', env: '  ', stored: '  ' }))
      .toEqual({ id: fallback, adoptExisting: false })
  })

  it('does not treat the generated fallback itself as an adopted existing window', () => {
    expect(pickMasterSessionId({ fallback, stored: fallback })).toEqual({ id: fallback, adoptExisting: false })
    expect(pickMasterSessionId({ fallback, configured: fallback })).toEqual({ id: fallback, adoptExisting: false })
  })

  it('never selects the front conversation window as the orchestrator, whichever source names it', () => {
    const front = 'session-front'
    expect(pickMasterSessionId({ fallback, configured: front, frontSessionId: front }))
      .toEqual({ id: fallback, adoptExisting: false, rejectedFrontId: front })
    expect(pickMasterSessionId({ fallback, env: front, frontSessionId: front }))
      .toEqual({ id: fallback, adoptExisting: false, rejectedFrontId: front })
    expect(pickMasterSessionId({ fallback, stored: front, frontSessionId: front }))
      .toEqual({ id: fallback, adoptExisting: false, rejectedFrontId: front })
    // Marking a front window without choosing a dispatcher keeps the generated dispatcher.
    expect(pickMasterSessionId({ fallback, frontSessionId: front })).toEqual({ id: fallback, adoptExisting: false })
    // A valid dispatcher is still adopted even when another source tries the front window.
    expect(pickMasterSessionId({ fallback, configured: 'session-orchestrator', env: front, stored: front, frontSessionId: front }))
      .toEqual({ id: 'session-orchestrator', adoptExisting: true })
  })
})
