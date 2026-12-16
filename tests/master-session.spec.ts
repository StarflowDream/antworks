import { describe, expect, it } from 'vitest'
import { pickMasterSessionId } from '../src/app/master-session.ts'

const fallback = 'orchestrator-abc123'

describe('pickMasterSessionId', () => {
  it('keeps the generated orchestrator id when nothing is configured', () => {
    expect(pickMasterSessionId({ fallback })).toEqual({ id: fallback, adoptExisting: false })
  })

  it('uses a configured existing window id and marks it adopted', () => {
    expect(pickMasterSessionId({ fallback, configured: 'session-8f812ad8-8135-468f-9467-2b5efba99f51' }))
      .toEqual({ id: 'session-8f812ad8-8135-468f-9467-2b5efba99f51', adoptExisting: true })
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
})
