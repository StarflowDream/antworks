/** Ticket detail page: stage and actions, Mandate details, note, read-only transcript, Inputs, Threads, and Assignments. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ApiError, usePoll, type TicketPageView, type TranscriptEntryView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, Tag, type IconName } from './controls.tsx'
import { decisionMark, reportDot, ticketMark } from './marks.ts'
import { usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { Earlier, ThreadLine, automatedRuns } from './rows.tsx'
import { actorName, errorText, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { ActionLink, ConfirmButton, ExternalLink, Hint, KeyValues, LabelValue, LoadState, MarkdownLite, PageHead, Section,
  LoadMore, StageMark, When } from './widgets.tsx'

type Input = TicketPageView['inputs'][number]
function InputLine({ input, earlier = [] }: { input: Input; earlier?: { id: string; at: string; preview: string }[] }) {
  const { t, navigate } = usePanel()
  const trigger = input.kind === 'trigger' ? input.trigger : undefined
  return <li className="dt-row">
    <Dot state={input.delivered ? 'idle' : 'warning'} label={input.delivered ? t('inputDelivered') : t('inputUndelivered')} />
    <div className="dt-row-main">
      {trigger ? <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'trigger',
        id: trigger.thread, query: { trigger: trigger.id } })}>
        {actorName(t, trigger.actor)}{t('labelSeparator')}{readableMarkers(t, trigger.preview) || t('empty')}
      </button></div> : <div className="dt-row-title">{valueLabel(t, 'input', input.kind)}</div>}
      <div className="dt-row-meta">{input.kind === 'trigger' && <span>{valueLabel(t, 'input', input.kind)}</span>}<When
        at={input.at} /></div>
      {(input.kind === 'text' || input.kind === 'note') && input.text && <div className="dt-row-quote"><MarkdownLite text={input.text} /></div>}
      {trigger?.handback && <Hint>{t('inputHandedBack', { reason: trigger.handback.reason })}</Hint>}
      <Earlier items={earlier} />
    </div>
  </li>
}
function InputList({ inputs }: { inputs: Input[] }) {
  const sender = (input: Input) => input.kind === 'trigger' && input.trigger && !input.trigger.human
    ? `${input.trigger.actor.source}:${input.trigger.actor.id}` : undefined
  const shown = (input: Input) => ({ id: input.id, at: input.at, preview: input.kind === 'trigger' ? input.trigger?.preview ?? '' : '' })
  return <ul className="dt-list">{automatedRuns(inputs, sender).map(run => <InputLine key={run.item.id} input={run.item}
    earlier={run.earlier.map(shown)} />)}</ul>
}

function Details({ icon, title, open = false, children }: { icon: IconName; title: ReactNode; open?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(open)
  return <DisclosureRow icon={<Icon name={icon} />} title={title} open={shown} onToggle={() => setShown(!shown)}>
    <div className="dt-disclosure-body">{children}</div>
  </DisclosureRow>
}
function Assignments({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  const report = (state: string) => t('assignmentReportShort', { state: valueLabel(t, 'report', state) })
  return <ul className="dt-list">{ticket.assignments.slice().reverse().map((item, index) => <li key={item.id} className="dt-row">
    <Dot state={item.state === 'running' ? reportDot(item.report?.state) : 'idle'} label={valueLabel(t, 'assignment', item.state)} />
    <div className="dt-row-main">
      <div className="dt-row-title">{t('assignmentNumber', { number: ticket.assignments.length - index })}</div>
      <div className="dt-row-meta">
        {/* A running Assignment whose worker reported a non-progress state has ended its turn; show that report as its tag and end its span there. */}
        {item.turnEndedAt && item.report ? <Tag tone="neutral">{report(item.report.state)}</Tag> : <Tag tone={item.state === 'running'
          ? 'info'
          : 'neutral'}>{valueLabel(t, 'assignment', item.state)}</Tag>}
        {item.state !== 'running' && item.report && <span>{report(item.report.state)}</span>}
        <span>{t('assignmentSpan', { from: when(item.startedAt ?? item.createdAt, t('lang')), to: when(item.endedAt ?? item.turnEndedAt,
          t('lang')) || t('now') })}</span>
        {item.endedReason && <span>{reasonLabel(t, item.endedReason)}</span>}
      </div>
    </div>
  </li>)}</ul>
}

const ROLE_KEYS = { user: 'transcriptRole.user', assistant: 'transcriptRole.assistant', tool: 'transcriptRole.tool' } as const
const STATUS_KEYS = { ok: 'transcriptStatus.ok', error: 'transcriptStatus.error', interrupted: 'transcriptStatus.interrupted' } as const

/**
 * Read-only transcript of the Ticket's worker Session. The first page is fetched once per Session (and on explicit
 * refresh/load more) — never polled, because each read is a host-wide persistence flush. Summaries load by default;
 * opening one entry fetches only that entry with `full=1`, the explicit second operation. No Session is opened.
 */
function TranscriptSection({ sessionId }: { sessionId: string | undefined }) {
  const { t, call, notify } = usePanel()
  const [entries, setEntries] = useState<TranscriptEntryView[]>([])
  const [nextAfter, setNextAfter] = useState<number | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error>()
  const [expanded, setExpanded] = useState<Record<number, string>>({})
  const [busySeq, setBusySeq] = useState<number | null>(null)
  const latest = useRef(0)

  const loadPage = async (after: number, replace: boolean) => {
    if (!sessionId) return
    const request = ++latest.current
    setLoading(true)
    setError(undefined)
    try {
      const page = await call('GET sessions/:id/transcript', { id: sessionId, query: { after, limit: 50 } })
      if (request !== latest.current) return
      setEntries(previous => replace ? page.entries : [...previous, ...page.entries])
      setNextAfter(page.has_more ? page.next_after : null)
    } catch (failure) {
      if (request === latest.current) setError(failure instanceof Error ? failure : new Error(String(failure)))
    } finally {
      if (request === latest.current) { setLoading(false); setLoaded(true) }
    }
  }
  // Fetch only when the worker Session changes (plus explicit refresh / load more); the Ticket's own poll never re-reads.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    latest.current++
    setEntries([]); setNextAfter(null); setExpanded({}); setError(undefined); setLoaded(false)
    if (sessionId) void loadPage(0, true)
    else setLoaded(true)
  }, [sessionId])
  const refresh = () => { setEntries([]); setNextAfter(null); setExpanded({}); void loadPage(0, true) }
  const toggle = async (entry: TranscriptEntryView) => {
    if (Object.hasOwn(expanded, entry.seq)) {
      setExpanded(previous => { const next = { ...previous }; delete next[entry.seq]; return next })
      return
    }
    if (entry.full !== undefined) { setExpanded(previous => ({ ...previous, [entry.seq]: entry.full ?? '' })); return }
    if (!sessionId) return
    setBusySeq(entry.seq)
    try {
      // The explicit full read: only the clicked raw event, not the whole Session.
      const page = await call('GET sessions/:id/transcript', { id: sessionId, query: { after: entry.seq, limit: 1, full: 1 } })
      const complete = page.entries.find(item => item.seq === entry.seq)
      setExpanded(previous => ({ ...previous, [entry.seq]: complete?.full ?? complete?.summary ?? '' }))
    } catch (failure) { notify(errorText(failure)) } finally { setBusySeq(null) }
  }
  const expandable = (entry: TranscriptEntryView) => entry.truncated || entry.full !== undefined
  const summaryOf = (entry: TranscriptEntryView): string => {
    if (entry.kind !== 'message') return ''
    return entry.summary || (entry.tool_names?.length ? t('transcriptToolCall', { tool: entry.tool_names.join(t('listSeparator')) }) : t('empty'))
  }
  const statusTag = (entry: TranscriptEntryView) => {
    const status = entry.status ?? 'ok'
    if (entry.kind === 'tool-call') return t('transcriptToolCall', { tool: entry.tool ?? t('empty') })
    return entry.tool ? t('transcriptToolResult', { tool: entry.tool, status: t(STATUS_KEYS[status]) })
      : t('transcriptToolResultUnknown', { status: t(STATUS_KEYS[status]) })
  }
  return <Section title={t('transcript')} count={loaded && entries.length ? entries.length : undefined} icon="message"
    action={<Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} disabled={loading || !sessionId}
      onClick={refresh}>{t('transcriptRefresh')}</Button>}>
    <Hint>{t('transcriptHint')}</Hint>
    {!sessionId && <Hint>{t('transcriptNoSession')}</Hint>}
    {error && <LoadState error={error} loading={false} />}
    {sessionId && loading && !entries.length && <Hint>{t('loading')}</Hint>}
    {sessionId && loaded && !error && !entries.length && <Hint>{t('transcriptEmpty')}</Hint>}
    {entries.length > 0 && <ul className="dt-list">{entries.map(entry => {
      const open = Object.hasOwn(expanded, entry.seq)
      const status = entry.status ?? 'ok'
      return <li key={entry.seq} className="dt-row">
        <Dot state={entry.role === 'user' ? 'idle' : status === 'error' ? 'error' : status === 'interrupted' ? 'warning' : 'done'} />
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span>{t(ROLE_KEYS[entry.role])}</span>
            {entry.kind !== 'message' && <Tag tone={entry.kind === 'tool-result' && status === 'error' ? 'danger' : 'neutral'}>{statusTag(entry)}</Tag>}
            {status === 'interrupted' && entry.kind === 'message' && <Tag tone="warning">{t('transcriptStatus.interrupted')}</Tag>}
          </div>
          {entry.kind === 'message' && <div className="dt-event-text">{summaryOf(entry)}</div>}
          {expandable(entry) && <button type="button" className="dt-textlink dt-more" aria-expanded={open} disabled={busySeq === entry.seq}
            onClick={() => { void toggle(entry) }}>{open ? t('collapse') : t('expand')}</button>}
          {open && <pre className="dt-pre">{expanded[entry.seq] ?? ''}</pre>}
          <div className="dt-row-meta"><When at={entry.time} />
            {entry.truncated && <span>{t('transcriptChars', { chars: entry.chars })}</span>}
            {entry.kind === 'message' && entry.tool_names?.length ? <span>{entry.tool_names.join(t('listSeparator'))}</span> : null}
          </div>
        </div>
      </li>
    })}</ul>}
    {nextAfter !== null && <LoadMore onMore={() => { void loadPage(nextAfter, false) }} />}
  </Section>
}

/** Structured note: posts to the TaskService note command, which appends a note Input that wakes a running worker. */
function NoteForm({ id, reload }: { id: string; reload: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const body = text.trim()
    if (!body || busy) return
    setBusy(true)
    try {
      await call('POST tickets/:id/note', { id, body: { text: body } })
      setText('')
      notify(t('noteSent'))
      await reload()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  return <Section title={t('noteTitle')} icon="inbox">
    <Hint>{t('noteHint')}</Hint>
    <form onSubmit={submit}>
      <textarea className="dt-textarea" rows={3} maxLength={4000} aria-label={t('noteLabel')} placeholder={t('notePlaceholder')}
        value={text} onChange={event => setText(event.target.value)} />
      <div className="dt-actions" style={{ marginTop: 8, justifyContent: 'flex-end' }}>
        <Button variant="primary" type="submit" disabled={busy || !text.trim()}>{t('noteSubmit')}</Button>
      </div>
    </form>
  </Section>
}
function MandateDetails({ ticket, actor }: { ticket: TicketPageView; actor: string }) {
  const { t, navigate } = usePanel()
  const { mandate, decision } = ticket
  const fact = (item: TicketPageView['basis']['facts'][number]): string => {
    if (item.name === 'legacyAuthority') return valueLabel(t, 'legacy', item.value)
    if (item.name === 'mode' || item.name === 'addressed') return valueLabel(t, item.name, item.value)
    if (item.name === 'admission') return valueLabel(t, 'admissionCell', item.value)
    if (item.name === 'rules') return item.value.map(rule => rule.name).join(t('listSeparator'))
    return item.name === 'sender' ? item.value : t('yes')
  }
  const { legacy } = ticket.basis
  // Omit `sender` when it matches `actor`, which is already shown on the status line.
  const facts = ticket.basis.facts.filter(item => !(item.name === 'sender' && item.value === actor))
  const direction = decision?.direction
  const rows: [string, ReactNode][] = decision ? [
    [t('term.trigger'), <button type="button" className="dt-trigger-link" onClick={() => navigate({ page: 'trigger', id: decision.thread,
      query: { trigger: decision.triggerIds[0] ?? '' } })}>
      <span className="dt-trigger-text">{readableMarkers(t, decision.preview) || t('empty')}</span>
      <span className="dt-row-meta"><span>{valueLabel(t, 'source', mandate.actor.source)} · {actor}</span><When at={decision.at} /></span>
    </button>],
    [t('term.decision'), <div className="dt-kv-stack">
      <span>{decisionMark(t, decision.outcome).label}</span>
      <Hint>{reasonLabel(t, decision.reason)}</Hint>
      {decision.rules.map(rule => <Hint key={rule.id}>{t(rule.matched ? 'ruleMatched' : 'ruleUnmatched', { rule: rule.name,
        reason: rule.reason })}</Hint>)}
      {direction && <Hint>{t('directionLine', { intent: t(direction.implementation_requested ? 'intentYes' : 'intentNo'),
        basis: valueLabel(t, 'targetBasis', direction.target_basis),
        design: t(direction.requires_design_decision ? 'designNeeded' : 'designNotNeeded') })} {t('directionEvidence',
          { evidence: direction.evidence })}</Hint>}
    </div>],
  ] : []
  const version = <button type="button" className="dt-textlink dt-mono" onClick={() => navigate(settingsRoute('eval',
    { version: mandate.policyVersion }))}>{mandate.policyVersion.slice(0, 8)}</button>
  return <Section title={t('mandateDetails')} icon="shield">
    <KeyValues rows={[...rows, [t('term.scope'), legacy ? t('legacyScopeShort') : mandate.scope || t('empty')],
      ...facts.map((item): [string, string] => [valueLabel(t, 'basis', item.name), fact(item)]),
      ...legacy ? [] : [[t('policyVersion'), version] as [string, ReactNode]]]} />
  </Section>
}

export function TicketPage({ id }: { id: string }) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET tickets/:id', { id }), [id])
  const after = async (request: Promise<unknown>) => { await request; await reload() }
  if (!data) return <><PageHead
    title={t('term.ticket')} />{error instanceof ApiError && error.missing ? <Hint>{t('ticketNotFound')}</Hint> : <LoadState
      error={error} loading />}</>
  const status = ticketMark(t, data)
  const actor = actorName(t, data.mandate.actor)
  const { legacy } = data.basis
  const undelivered = data.inputs.filter(input => !input.delivered)
  const failedText = /^(?:\w+Error|Error)\b[:：]/.test(data.summary)
  const failed = data.stage === 'person' && data.action === 'failed'
  const opening = data.threads.find(thread => thread.url)
  const ended = data.ended && (() => {
    const outcome = valueLabel(t, 'outcome', data.ended.outcome), reason = reasonLabel(t, data.ended.reason), time = when(data.ended.at,
      t('lang'))
    return reason ? t('endedAt', { time, outcome, reason }) : t('endedAtShort', { time, outcome })
  })()
  const channel = data.channels[0]
  const transcriptSession = data.assignments.findLast(item => item.ref)?.ref
  return <>
    <PageHead title={data.title}>
      {opening?.url && <ActionLink href={opening.url}>{t('openThread', { source: valueLabel(t, 'source', opening.source) })}</ActionLink>}
      {data.actions.retry && <ConfirmButton variant="outline" icon="refresh" label={t('retry')} title={t('retryTitle')}
        message={t('retryConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/retry', { id }))} />}
    </PageHead>
    {error && <LoadState error={error} loading={false} />}
    <div className="dt-row-meta dt-status-line">
      <StageMark state={status.dot} icon={status.icon} label={status.label} />
      <LabelValue label={t('ticketMandateLabel')} value={valueLabel(t, 'strength', data.mandate.strength)} />
      <LabelValue label={t('ticketActorLabel')} value={`${valueLabel(t, 'source', data.mandate.actor.source)} · ${actor}`} />
      <LabelValue label={t('ticketUpdatedLabel')} value={when(data.updatedAt, t('lang'))} />
    </div>
    {ended && <Hint>{ended}</Hint>}
    {data.attention && <div className="dt-banner"><span className="dt-banner-label">{t('attentionPrefix')}</span><MarkdownLite
      text={data.attention.question} />
      {channel && <div className="dt-banner-actions">
        <ActionLink href={channel.url} icon="message">{t('answerIn', { source: valueLabel(t, 'source', channel.source) })}</ActionLink>
      </div>}</div>}
    {/* Ordinary progress stays in the Session/Channels; only a report that halted work (blocked/failed) is shown here. */}
    {data.actions.retry && data.summary && <p className={`dt-banner${failed ? ' dt-danger' : ''}${failedText ? ' dt-mono' : ''}`}>
      <span className="dt-banner-label">{t(failed ? 'failedPrefix' : 'blockedPrefix')}</span>{data.summary}
    </p>}
    {data.deliveryError && <p className="dt-banner dt-danger dt-mono">
      <span className="dt-banner-label">{t('deliveryFailedPrefix')}</span>{data.deliveryError}
    </p>}
    <MandateDetails ticket={data} actor={actor} />
    {!data.ended && <NoteForm id={data.id} reload={reload} />}
    <TranscriptSection sessionId={transcriptSession} />
    {undelivered.length > 0 && <Section title={t('undeliveredInputs')} count={undelivered.length}>
      <Hint>{data.deliveryError ? t('inputRetryHint') : data.paused ? t('inputPausedHint') : t('inputWaitingHint')}</Hint>
      <InputList inputs={undelivered} />
    </Section>}
    {data.threads.length > 0 && <Section title={t('subscribedThreads')} count={data.threads.length}>
      <ul className="dt-list">{data.threads.map(thread => <ThreadLine key={thread.key} thread={thread} ticketId={data.id}
        context={thread.context} />)}</ul>
    </Section>}
    <div className="dt-details">
      {/* A single Assignment adds nothing beyond the status line; list Assignments only once work has been resumed or handed over. */}
      {data.assignments.length > 1 && <Details icon="queue" title={`${t('term.assignment')} · ${data.assignments.length}`} open><Assignments
        ticket={data} /></Details>}
      {data.environment.length > 0 && <Details icon="settings" title={t('term.environment')}>
        <table className="dt-table"><tbody>{data.environment.map(variable => <tr key={variable.key} title={localized(t,
          variable.description)}>
          <td className="dt-mono">{variable.key}</td><td className="dt-mono">{variable.value || <span
            className="dt-hint">{t('empty')}</span>}</td>
        </tr>)}</tbody></table>
      </Details>}
      <Details icon="message" title={t('term.channel')}>
        <ul className="dt-plain-list">{data.channels.map((item, index) => <li key={index}>
          <ExternalLink href={item.url} icon={item.source === 'github' ? 'pull' : 'message'}>{localized(t, item.label)}</ExternalLink>
        </li>)}</ul>
      </Details>
      {data.inputs.length > undelivered.length && <Details icon="inbox" title={t('deliveredInputs',
        { count: data.inputs.length - undelivered.length })}>
        <InputList inputs={data.inputs.filter(input => input.delivered)} />
      </Details>}
      <Details icon="hash" title={t('identifiers')}>
        <KeyValues rows={[[t('ticketId'), <span className="dt-mono">{data.id}</span>], [t('executionDirectory'), <span
          className="dt-mono">{data.directory ?? t('empty')}</span>],
          ...legacy && data.mandate.scope ? [[t('legacyAssignment'), <span
            className="dt-mono dt-clamp">{data.mandate.scope}</span>] as [string, ReactNode]] : []]} />
      </Details>
    </div>
    {data.actions.stop && <div className="dt-danger-zone">
      <span className="dt-hint">{t('stopHint')}</span>
      <ConfirmButton variant="outline" label={t('stop')} title={t('stopConfirmTitle')} message={t('stopConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/stop', { id }))} />
    </div>}
  </>
}
