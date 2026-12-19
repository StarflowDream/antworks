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

  it('lets config win over stored, and uses the stored id when nothing is configured', () => {
    expect(pickMasterSessionId({ fallback, configured: 'session-config', stored: 'session-stored' }))
      .toEqual({ id: 'session-config', adoptExisting: true })
    expect(pickMasterSessionId({ fallback, stored: 'session-stored' }))
      .toEqual({ id: 'session-stored', adoptExisting: true })
  })

  it('ignores DSH_SUPERAGENT_MASTER_SESSION_ID: only config, the stored KV id and the fallback choose the dispatcher', () => {
    const previous = process.env.DSH_SUPERAGENT_MASTER_SESSION_ID
    process.env.DSH_SUPERAGENT_MASTER_SESSION_ID = 'session-env'
    try {
      expect(pickMasterSessionId({ fallback })).toEqual({ id: fallback, adoptExisting: false })
      expect(pickMasterSessionId({ fallback, stored: 'session-stored' })).toEqual({ id: 'session-stored', adoptExisting: true })
    } finally {
      if (previous === undefined) delete process.env.DSH_SUPERAGENT_MASTER_SESSION_ID
      else process.env.DSH_SUPERAGENT_MASTER_SESSION_ID = previous
    }
  })

  it('trims whitespace and ignores blank overrides', () => {
    expect(pickMasterSessionId({ fallback, configured: '  session-trim  ', stored: '   ' }))
      .toEqual({ id: 'session-trim', adoptExisting: true })
    expect(pickMasterSessionId({ fallback, configured: '   ', stored: '  ' }))
      .toEqual({ id: fallback, adoptExisting: false })
  })

  it('does not treat the generated fallback itself as an adopted existing window', () => {
    expect(pickMasterSessionId({ fallback, stored: fallback })).toEqual({ id: fallback, adoptExisting: false })
    expect(pickMasterSessionId({ fallback, configured: fallback })).toEqual({ id: fallback, adoptExisting: false })
  })

  it('never selects the front conversation window as the orchestrator, whether configured or stored', () => {
    const front = 'session-front'
    expect(pickMasterSessionId({ fallback, configured: front, frontSessionId: front }))
      .toEqual({ id: fallback, adoptExisting: false, rejectedFrontId: front })
    expect(pickMasterSessionId({ fallback, stored: front, frontSessionId: front }))
      .toEqual({ id: fallback, adoptExisting: false, rejectedFrontId: front })
    // Marking a front window without choosing a dispatcher keeps the generated dispatcher.
    expect(pickMasterSessionId({ fallback, frontSessionId: front })).toEqual({ id: fallback, adoptExisting: false })
    // A valid dispatcher is still adopted even when another source tries the front window.
    expect(pickMasterSessionId({ fallback, configured: 'session-orchestrator', stored: front, frontSessionId: front }))
      .toEqual({ id: 'session-orchestrator', adoptExisting: true })
  })
})
