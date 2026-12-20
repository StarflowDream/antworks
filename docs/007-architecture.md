# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes, effects and the FrontBridge pump. `ready` marks completion of startup.

Shutdown cancels turns, stops the FrontBridge pump and releases its unaccepted lease, waits for passes, effects, the Bridge and agents, restores the legacy process-wide worker environment when that fallback was used, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the configured repositories and accounts by probing their CLIs the way worker shells run them, writes the workers' command shims and git configuration, binds the worker environment to worker Sessions' preset-scoped shell executors (or falls back to the legacy process-wide environment on older hosts), and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result and the attention message, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention` |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).
- Ticket dependencies: `Tickets.create` records an accept's `dependsOn` and the still-open subset in `waitingOn`, leaving the first Assignment pending; `Tickets.end` clears or drops waiters through `releaseDependents`. A ticket waiting on prerequisites is `working/queued`, and `DshExecutor.resume`, `Tickets.addInput` and `Tickets.create` never start its pending Assignment while `waitingOn` is non-empty.

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Flow and FrontBridge repositories:** `flow` appends and lists `flow_fact`; `questions` stores the single live Question per Ticket; `bridge` (`src/app/bridge-store.ts`) reads and writes FrontBridge's `notice` current entries per `(consumer_id, coalesce_key)`, `wake` attempts and `bridge_cursor`. `exclusive` runs one immediate write transaction across connections (nested calls reuse the savepoint); `afterCommit` queues callbacks after the outermost commit, and `onFlowChanged` kicks FrontBridge after a new fact commits. Opening a database deletes pending legacy `effect` rows of kind `front`, so an old front wake never replays.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### FrontBridge

`FrontBridge` (`src/app/front-bridge.ts`) is the only owner of `notice`, `wake` and `bridge_cursor` and the only exit that wakes or notifies the human-facing conversation window. Domain transactions append `flow_fact` only; the Bridge consumes those facts with a monotonic `seq` cursor in its own `Store.exclusive` transaction and folds them deterministically into current notices at `ticket:<ticketId>:attention` and `ticket:<ticketId>:status`:

- `task.ready`, `task.blocked`, `task.failed` and the terminal `task.completed/merged/stopped/cancelled/dropped` facts create or replace the status notice; a terminal fact also invalidates a still-pending attention notice for the same Ticket. `task.progress`, `task.waiting`, `task.resumed`, `attention.resolved`, and `answer.accepted/delivered/read` are quiet: they update notice state/description (or cursor only for progress/waiting/submitted/pause facts) and never create a wake. `answer.delivery_failed` reopens its attention notice as must-wake, and `attention.raised` replaces a previous question's pointer at the attention key. Every material update increments the notice `revision`; replaying facts already applied does not advance it because each notice records the fact `seq` it reflects.
- A notice is only a pointer, never task truth. Before building or sending a digest the pump re-reads the current Ticket and Question rows: an attention notice is live only while its Ticket is open and its Question is `open` (or `delivery_failed`); a status notice must match the current Ticket ending (`outcome`/`at`) or the latest Assignment's current report (`state`/`at`). Stale notices are marked `resolved`/`superseded`/`cancelled`/`expired` (or `resolved` while an answer is in flight) and removed from the digest; a wake whose references all became stale is cancelled without a host call. If the domain changed after folding and before the host became idle, the pre-send revalidation still filters it.
- `pump()` runs only through the injected `FrontBridgeAdapter`. The real Runtime adapter resolves the configured front Agent from `ctx.agents.get(frontSessionId)` (never the dispatcher or a worker), checks the host's live `agent.status` (`idle` or `running`) right before delivery, and sends only when it is `idle` through the shared `AgentDelivery` in queue mode (`followup`). A busy front receives zero host calls; only the projection/cursor and a scheduled wake change. The adapter returns `accepted` only after the host accepted the message and persistence flushed; `busy`/`unavailable` do not count as attempts. The digest is one pointer-only text listing at most 8 ticket groups (priority order, same-ticket notices merged, same-key facts already coalesced into one notice) with `notice_id`/`revision`/`ticket_id`/`question_id`/`version` coordinates, short previews, and hints to read current state through `superagent_status` and answer through the currently available `superagent_answer` tool schema. Overflow adds `另有 N 项…`; no raw fact JSON is included.
- Wake delivery uses request id `flow:<wakeId>` and host message id `dsh-superagent:flow:<wakeId>`. A single active wake per consumer is guarded by a SQLite `lease_until`/`lease_owner` in the wake row; an expired lease can be taken over once, and only the current owner records `accepted`. `queued_host` means the host accepted the message; it becomes `consumed` only when the host's matching `user/message` is observed in live events or restored history (`AgentDelivery.consumed`/`state`; never `holds`, which also counts pending inbox messages). Consumption marks only still-matching notice revisions `consumed`; changed revisions remain pending for the next wake. Host failure retries the same wake/message id with exponential backoff; an unread/lost `queued_host` message is retried with the same id after the timeout, and after the attempt limit the wake becomes `dead`, its queued notices return to `pending`, the single-flight slot is freed and a fresh wake id is allowed after a cooldown. Missing front Agents keep notices and a scheduled wake with `front_unavailable` on the `front` health entry; a rebuilt front window with another Session id receives the pending digest. Restart recovery reads the wake and the host history; a consumed message is not resent. Tests use a controllable fake adapter and clock; the rc.4 real-host S1 timing and consumption path are still a real-run gate, not claimed by these unit tests.
- The old `front` effect kind, `frontNotice` and `Sessions.relay`'s front enqueue are retired; the orchestrator's `relay`/`notice` effects remain. Pending legacy `effect` rows of kind `front` are deleted when the Store opens and never run. The Bridge does not implement P3's TaskService query/answer/control surface: its digest points at the currently registered `superagent_*` tools and current Store coordinates. P1 currently emits no `task.submitted`, `pause.changed` or `answer.delivery_failed` facts (the first two fold to cursor only; `answer.delivery_failed` is handled when P3's answer failure path emits it).

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

The Bilibili comments and DM Channels post replies through `sendCommentReply` / `sendDmMessage`, which throw a readable `BiliOutboundError`. A transport timeout or network error is marked retryable and propagates to the Outbox, which retries it with the reply backoff (5 s doubling to 300 s). A terminal B站 response — HTTP 412 risk control, non-JSON, business `code != 0`, or an invalid target — is not retryable: the Channel logs the reason with `console.warn` and returns `gone`, so the Outbox settles the receipt as dropped with `channelGone` instead of retrying every five minutes. That is a deliberate trade-off: the receipt keeps only the drop reason, and the message is not re-sent automatically after the risk-control window passes. Neither Bilibili API has an idempotency token, so a retry after the server accepted a request whose response was lost can duplicate a reply or DM. DM sending signs each request with WBI (`wts` and `w_rid` from `signWbiQuery`) using the mixin key obtained from `GET /x/web-interface/nav`.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. `activeCount` supplies panel load.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment or fields listed in `SETUP_FIELDS` (`src/deployment.ts`).

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions.

For workers and their subagents, `decorate`/`limitSubagent` bind the worker environment to the Session's preset-scoped shell executor (`ctx.agentPresets.serviceFor(agent, 'shell')`). `install` also wraps DSH's `tools/execute` waterfall with an `AsyncLocalStorage` marker while a worker-tree tool call dispatches; the scoped executor's `resolve` adds the environment overlay only for those calls. Host Sessions, unrelated agents and concurrent calls on a shared `standard` preset executor therefore keep the operator's environment without `process.env` ever being changed.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects; `relay` never notifies the front window. `src/app/notices.ts` defines their content. `deliverWake` is the FrontBridge-only queue delivery through the shared `AgentDelivery`; `deliveryState` reports the host's `consumed`/`pending`/`absent` state for a request id, where only a host `user/message` counts as consumed. `AgentDelivery` also exposes `consumed` and `state` for the same distinction.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register built-in skills only for GitHub and Feishu. Migration converts their schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/local/roles/matrix.ts` | P4a single role/tool/permission matrix: `FRONT_ALLOWED_TOOLS` (personal whitelist + `cua_run_code` + 8 `superagent_*`, no official `orchestrator_*` management tools), `WORK_TOOLS`, `ROUTER_TOOLS`, approved/denied worker skills, per-role CUA policy (`host-per-application-approval` except hidden orchestrator `not-offered-and-guard-denied`) and `ROLE_MATRIX`; front-policy and sessions import their lists from here |
| `src/local/roles/skills.ts` | P4a worker skill allowlist: verifies `local-skills.manifest.json` against `local-skills/` (host version `0.3.0-rc.4`, per-file size/sha256, 44 files / 126,179 bytes for `dsh-doc`, canonical tree hash, exact approved set, no extra root entries/symlinks) and fails closed with a `SkillPolicy.health()` error; `installSkillAllowlist` wraps the shared skills registry `snapshot`/`list`/`get` so engineer workers and their subagents see only `dsh-doc`, research workers see zero skills, and other scopes are untouched |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `GithubAccountsSchema` accepts `repositories` rows (first is primary) and the legacy single `repository`, normalized into `Deployment.repositories` with `repository` as primary alias; `resolveDeployment` verifies the agent account's push access to every repository and `resolveFeishuBot` reads the bot, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session once the host's catalog lists it; retained helper, the panel itself no longer opens Sessions |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/bili-outbox.ts` | Unified Bili Outbox collaborator used by `Outbox` for `channel.source === 'bili'` messages: extends the same receipts/`reply` effect with idempotency keys, daily quota reservation/backlog, shared 412 cooldown + nav read probe, global/per-kind rate limit and `sent`/`gone`/`unknown`/`failed` delivery classification (timeouts are `unknown`, never resent automatically) |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay`; no front-window notice construction (FrontBridge owns that) |
| `src/app/store.ts` | The Store, `Receipt`, a message of the outbox, `FlowDatabase`, `exclusive`, `onFlowChanged`, and its `flow`/`questions`/`bridge` repositories; legacy `front` effect rows are deleted on open |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/effects.ts` | Effects; the retired `front` kind is gone |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions; `deliverWake` and `deliveryState` are the FrontBridge host path (no front effect handler or `relay` front enqueue) |
| `src/app/bridge-store.ts` | `createBridgeRepository` and the FrontBridge-owned notice, wake and cursor rows in SQLite |
| `src/app/front-bridge.ts` | `FrontBridge`, `FrontBridgeAdapter` and `FRONT_CONSUMER`: fold `flow_fact` into notices, revalidate against Ticket/Question truth, and deliver one pointer digest through the host AgentDelivery queue path with lease, retry, timeout/dead-letter and consumption tracking |
| `src/app/watchdog.ts` | `Watchdog`: the Runtime's periodic read-only observer. Each tick scans Thread/Ticket/Question state and the Executor's read-only `quiescence` snapshot, then writes at most one `watchdog.raised` / `watchdog.resolved` flow fact per incident (stable event ids). v2 wakes for findings no existing must notice covers: uncovered delivery errors, stale pending assignments, missing worker agents, plus progress-stalled (running Assignment, idle agent, no jobs/subagents/pending effects, quiet past `progressStaleMs`), repeated-failure (≥`failureThreshold` failed reports inside `failureWindowMs` while the latest report is still failed) and a one-time question-reminder for a Question still `open` past `questionRemindMs`. Semantic deviation assessment and automatic recovery (Phase 2) are not implemented; it never calls TaskService, the outbox, retry, stop or settings, and only suggests recovery in literal text |
| `src/app/recall.ts` | Ticket recall v1: `ticketRecallDraft` deterministically turns a `completed`/`merged` ticket's latest `ready` report (substantive summary only), its acceptance Decision and pointers into a Honeykeep `superagent-tickets` memory; `Recall` is the Runtime effect that consumes `task.completed`/`task.merged` flow facts from a persisted cursor, writes each ticket once through an injectable sink (the live sink dynamically imports honeykeep's `rememberMemory` with observed evidence and a configurable `DSH_HONEYKEEP_MEMORY_MODULE`/`HONEYKEEP_DB`), retries a failed write on the next tick with `recall` health=error, and skips dropped/stopped/cancelled tickets, non-ready reports, trivial summaries, paused/closing/unconfigured runtimes; `searchTicketRecall`/`recallCard` back the main-only `recall/<query>` resource |
| `src/app/speculate.ts` | `rb-speculate` v1: `speculateCandidate` (strict predicate: enabled + observe, single-trigger ignored Decision with `audit.would_accept===true`, every matched rule whitelisted and still enabled, Source whitelisted) and the `Speculator` effect. It scans new `decision` rows from a persisted rowid cursor seeded at the current maximum (no historical backfill), launches the injected read-only `runner` under a per-local-day KV quota and `maxConcurrent`, and stores only KV (`speculate:job:<decisionId>`, `speculate:stats`, cursor/quota/breaker): draft ≤2KB, TTL expiry → `discarded(expired)`, later same-thread accept → `useful`, restart of leftover active → `discarded(restart)`, failure/timeout → `failed`/`timeout` with health=error and a breaker after 3 consecutive failures (reset by disabling+re-enabling or `resetCircuit`). The default `prefetchRunner` is a deterministic read-only Store prefetch (thread messages, related tickets, resource pointers) and starts no Session/model. Never writes Ticket/flow_fact/notice/wake/outbox/command |
| `src/app/front-policy.ts` | `FRONT_ALLOWED_TOOLS` and `installFrontPolicy`: the human-facing conversation window's runtime tool whitelist (a per-Agent deny mask computed from the tools the Agent sees); `cua_run_code` is whitelisted and keeps host CUA's own per-application approval (no local guard) |
| `src/app/front-controls.ts` | `installFrontControls` and the eight conversation-window `superagent_submit` / `superagent_status` / `superagent_inbox` / `superagent_stop` / `superagent_stop_all` / `superagent_pause` / `superagent_answer` / `superagent_retry` tools: registered on the front Agent only, strict schemas and the owner `userQuestions` approval gate for stop/stop_all/retry/answer; every business action delegates to TaskService; `superagent_status` also returns the live per-part health entries (including the `watchdog` last tick) |
| `src/app/front-confirm.ts` | `askOwnerApproval` and `verifyApprovalAnswer`: builds the server-constant `intent.kind='approval'` question for the host `userQuestions.ask`, verifies the structured answer strictly (one answer, matching id, exactly the approve label, no custom text), holds one pending confirmation per front agent, and maps reject/cancel/timeout/unavailable/bad-answer to fail-closed outcomes (never `ctx.approval`) |
| `src/app/task-service.ts` | `TaskService`: the single control/query implementation. `view`/`inbox`/`stopStatus` read Store/Question/executor truth (inbox reuses FrontBridge's `noticeLiveness`); `submit` writes a real front Trigger through `Engine.receive`; `stop`/`stopAll` (one transaction, frozen snapshot, truthful quiescence)/`pause`/`answer`/`retry`/`note` validate, go through the Engine, and write `flow_fact` plus `command` audit/idempotency rows; `refuse` records non-approved confirmations |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session; `consumed`/`state` distinguish a host `user/message` from a pending inbox message |
| `src/app/transcript.ts` | P4b read-only transcript viewer: `readTranscript` flushes `ctx.sessionPersistence`, opens a read-only handle, pages with `handle.read(offset, length)` and closes it; only the dispatcher Session and Ticket worker Sessions are readable (`transcriptOwner`), default entries are bounded, secret-redacted summaries (`redactSecrets`) with whitelisted time/role/summary/tool/status fields, `full=1` is the explicit full read, and malformed/absent/unreadable logs raise `TranscriptError` |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/master-session.ts` | `pickMasterSessionId`: chooses the background dispatcher (orchestrator) window id from explicit `orchestratorSessionId`, the stored id (`KV.runtime.masterId`) or the generated fallback (no environment variable or alias); reports whether an existing window's title/permissions are adopted and refuses an id that names the human-facing `frontSessionId` |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools |
| `src/app/tools/executor.ts` | An Executor Session's tools (plus the worker's local `todo_write`) |
| `src/app/tools/todo.ts` | The worker's local `todo_write`: schema, trim/duplicate checks, state counts and the `todo/write` session event (rc.4's host `dsh-tool-todo` never registers inside the worker preset) |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure; `GET sessions/:id/transcript` (read-only, owner-checked, summarized unless `full=1`) and the TaskService-backed ticket controls (`stop`, `retry`, `note`, `answer`, `stop-all`, pause) |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, `WorkerSlots`, `ticketExecution` (pins the origin Trigger's GitHub repository on `execution.repository`), `inputMessage` and `mandateInstructions` |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents`, `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, scoped to the primary or a `withRepository`-selected configured repository and validated; account-level `notifications`/`notificationPages` for the one allowed out-of-repository path; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's worker environment: the explicit overlay and its worker-call scoping (`scopeWorkerShell`, `withWorkerEnvironment`), the legacy process-wide fallback, command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/watchdog.ts` | `scanWatchdog`, `watchdogIncidents`, the stable event ids, `watchdogProgressActivityAt` and `summarizeWatchdog`: side-effect-free scan of durable Thread/Ticket/Question state for overdue Evals, waiting questions, stale assignments, delivery errors, failed reports, missing worker agents, idle stalled work, repeated failures and open-question reminders, with evidence, a stable incident key, a `wake` flag and a `coveredBy` existing-notice marker |
| `src/sources/kind.ts` | The `SourceKind` protocol; `ChannelLinks` carries the configured repository list and `find` receives the deployment so GitHub resolves primary versus secondary keys |
| `src/sources/registry.ts` | `SourceRegistry`; `find` forwards the deployment to kind finders |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: one account-level notifications call filtered to the configured repositories, then each repository's observed streams, default-branch CI, open Tickets' PRs with their CI, and subscribed Threads; primary keeps legacy keys and secondary repositories namespace thread/CI/stream/cursor/retry state |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, repository-qualified GitHub addresses, thread keys and state keys; primary keeps legacy `github:<number>` forms, secondary repositories use `<owner>/<name>:<number>` |
| `src/sources/github-pull.ts` | The pull request rules with repository predicates: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed, with per-follow repository URLs |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies in the Channel address or thread repository, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources and `githubThreadContext`, scoped to the selected/candidate repository; an Issue's or pull request's conversation by page |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/front.ts` | The internal `front` SourceKind (`FRONT_SOURCE`, `frontOwner`, `frontKind`, `withFrontPolicy`, `frontTrigger`): fixed owner actor, per-request owner thread, `addressed:'direct'` Triggers, no Channel/polling/thread context; `internal: true` keeps it out of configurable Source lists while its Policy part always allows the owner |
| `src/sources/local.ts` | The local mailbox kind and plugin entry, exported as `./local-watch`: one `.jsonl` per recipient read as events, so the engine runs without GitHub or Feishu |
| `src/sources/bili-api.ts` | Shared Bilibili credential loading and Cookie headers for both B站 sources, WBI mixin-key/signature helpers (`wbiMixinKey`, `signWbiQuery`, cached `getWbiMixinKey`), `BiliOutboundError`, and `settleBiliDelivery` for the terminal-versus-retryable outbound policy |
| `src/sources/bili-comments.ts` | The Bilibili comments kind and plugin entry, exported as `./bili-comments-watch`: polls top-level comments of recent videos into Triggers marked addressed direct (listed commenters are explicit, others follow admission.unlistedAddressed) carrying a comment reply Channel (first round seeds seen comments); its Channel links to the video comment and posts replies to `/x/v2/reply/add`, returning `sent` or terminal `gone` |
| `src/sources/bili-dm.ts` | The Bilibili direct-message kind and plugin entry, exported as `./bili-dm-watch`: polls DM conversations and turns new incoming messages into Triggers carrying a DM reply Channel (first round seeds seen messages); its Channel links to the web message thread and sends plain-text DMs via WBI-signed `/web_im/v1/web_im/send_msg`, returning `sent` or terminal `gone` |
| `src/sources/bili.ts` | The unified `bili` SourceKind and plugin entry, exported as `./bili-watch`: one poll loop with per-channel due times for comments + DMs, one credential (`resolveCredentialFile`), one `bili:*` seen/cursor/state namespace with legacy `bili-comments:seen:*`/`bili-dm:seen:*` import, shared 412 cooldown/probe, comment Triggers through Policy/Eval, DM Triggers with route/command metadata for owner/Azure/trusted senders, durable inbox items + main-window notices for owner/Azure, persona auto-replies for all routes via the unified Outbox, and Channel link/fallback-send compatibility |
| `src/sources/bili-routing.ts` | Pure B站 DM routing (owner uid `3461563925137842`, 阿箸Azure uid `326328736`, other trusted, other): `notice`/`autoReply`/`commands`/`confirmRisky` policy, heuristic command + risk detection (`requiresConfirmation`, `awaitingConfirmation`, `confirmWith: 'owner'`) and bounded persona auto-reply composition (no paths/config) |
| `src/sources/bili-control.ts` | Shared KV ledgers for the unified B站 flow: `bili:cooldown` (412 exponential 10→20→40→60 min + probe gate), `bili:quota:<day>:<bucket>` (Asia/Shanghai day reservation/release) and `bili:rate` (global + comment/DM send gaps) |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, structured note form, read-only worker transcript viewer (summary list, explicit per-entry full read, Load more, refresh), Inputs and Assignments; the viewer calls only the panel transcript route and never opens a host Session |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |

`src/sources/github.ts`, `src/sources/feishu.ts`, `src/sources/local.ts`, `src/sources/bili.ts`, `src/sources/bili-comments.ts` and `src/sources/bili-dm.ts` are also the entries of the Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch`, `./feishu-watch`, `./local-watch`, `./bili-watch`, `./bili-comments-watch` and `./bili-dm-watch`. The bundle's `cordis.patch.yml` inserts those plugins, with Feishu, local and the deprecated bili-comments/bili-dm disabled by default; the single unified `dsh-superagent-bili` (`dsh-superagent/bili-watch`) is enabled (v1.5, 2026-12-20).

## Tests

| Test | Covers |
| --- | --- |
| `tests/local/todo-write-tool.spec.ts` | Worker `todo_write` tool: trims content, rejects blanks/duplicates, counts states and appends `todo/write` to the agent session |
| `tests/local/p4a-roles-skills.spec.ts` | P4a contract: pinned `dsh-doc` manifest (44 files/126,179 bytes/version/tree hash), source/app vs deployed-lib root resolution, worker-only catalogue/list/get allowlist (forged/extra/`dsh-upgrade-plugin` excluded, research zero, front untouched), fail-closed on missing/modified/extra file or unapproved directory/manifest attempt, role matrix and CUA policy, engineer `includeDefaultRoots:false` + deploy-relative `customSkillDirs`, research/router no skill modules, explicit `tool-todo.reminder.enabled:false` for the rc.4 todo_write regression |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/flow-domain.spec.ts` | The P1b flow layer on a real Store: `task.*` facts and Questions written in the same transaction as reports, retries and ends, answer inputs delivered and read, atomic rollback when a fact cannot be appended, and the Runtime passing its Store flow and Question repositories to the Engine and Executor |
| `tests/front-bridge.spec.ts` | The P2 FrontBridge on a real Store with a fake host adapter and clock: quiet-progress cursor folding, busy zero-delivery then one pointer digest, same-key/same-ticket merging and overflow, pre-delivery revalidation after answers/resolutions/ticket ends/version changes/stale pointers, `answer.accepted` quiet updates and `answer.delivery_failed` reopen, exponential retry on the same wake/message id, queued_host timeout with host dedup, dead-letter and cooldown/new wake id, restart/consumed/lost-message recovery, SQLite lease contention and front rebuild |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/github-multi-repo.spec.ts` | Multiple GitHub repositories on one Source: legacy/single and `repositories` normalization, per-repository push verification, scoped `Commands` including the account notifications exception, repository-qualified thread/channel/state identities, one filtered notifications call, per-repository streams and default-branch CI, per-repository replies and links, PR binding by repository, and per-Ticket repository environment/execution |
| `tests/local.spec.ts` | The local mailbox Source: message-to-Trigger mapping, Thread roots, the agent's own messages dropped, poll positions, idempotent replies whose `re` carries the thread root, scope, and policy members coming only from saved settings (no `DSH_SUPERAGENT_LOCAL_ALLOWED`) |
| `tests/bili-comments.spec.ts` | The Bilibili comments Source: recent-video selection, top-level comment to Trigger mapping with direct addressing and its reply Channel and link, first-poll seeding and cursor deduplication; outbound reply form/headers/Cookie, terminal 412/non-JSON/code failures returning `gone` once with a readable warning, and retryable transport errors |
| `tests/bili-dm.spec.ts` | The Bilibili direct-message Source: credential loading and headers, conversation polling, first-poll seeding, uid:msg_key deduplication, fromMe/empty filtering, new-message Triggers with their reply Channel and link, error health reporting; WBI mixin-key/signature vectors, nav fetching and caching, `send_msg` query/form/Cookie/Chinese JSON content, terminal failures returning `gone` once, and retryable transport errors |
| `tests/bili.spec.ts` | Unified `bili` Source and Bili Outbox (v1.5): owner/阿箸Azure/trusted/other routing and command-risk metadata, plain-text auto-reply composition without paths/config, comment+DM Trigger mapping, seeding and seen dedupe, legacy seen union, 412 cooldown + probe gating, error/ready health loop, quota reservation/release/next-day backlog, rate gaps, Outbox idempotency (sha256 comment key, inbound ack collapse, client_request_id), timeout=unknown with no resend, 412 gone + shared cooldown zero-request hold, limited retry of definite pre-send failures |
| `tests/watchdog.spec.ts` | The read-only watchdog scan: overdue Evals, waiting questions, stale assignments, failed reports, uncovered delivery errors, missing worker agents (conservative quiescence evidence), paused/waitingOn suppression, the one-line summary and the wake/coveredBy split |
| `tests/watchdog-flow.spec.ts` | Watchdog v1 through a real Store and FrontBridge: `watchdog.raised` / `watchdog.resolved` folded into one notice per (ticket, rule), digest carries evidence and literal suggestion, repeated ticks do not duplicate, a resolved/recovered/ended ticket leaves no stale notice |
| `tests/watchdog-effect.spec.ts` | The Watchdog effect: start/stop with injectable clock and interval, idempotent raised/resolved facts, error isolation via the `watchdog` health entry, and the v1 red line that nothing but flow facts is written (no TaskService command, outbox, retry, stop or setting) |
| `tests/watchdog-v2.spec.ts` | Watchdog v2 pure rules: progress-stalled only for a clean idle agent past the window (never for running agents, live jobs/subagents/pending effects, fresh deliveries, parked reports, undelivered inputs or questions), repeated-failure only inside the window while the latest report is still failed, one reminder per open Question, threshold injectability and paused suppression |
| `tests/watchdog-v2-flow.spec.ts` | Watchdog v2 through a real Store and FrontBridge: the three new rules raise once, fold into pending notices with rule/evidence/suggestion, deliver a digest, reopen on a newer failure, resolve on recovery/answer, and the Bridge's liveness check retires progress-stalled on new activity and question-reminder on an answered Question; no command/outbox/effect/wake or ticket/question write is made by Watchdog |
| `tests/recall.spec.ts` | Ticket recall v1: deterministic draft for completed/merged tickets only (dropped/stopped/cancelled, non-ready reports, trivial summaries excluded), summary/title clipping, keywords and pointer evidence; the live Honeykeep sink on a temporary DB plus search and archiving; the `Recall` effect's once-per-ticket persisted markers, replay/restart dedupe, sink failure → `recall` health error → next-tick retry, and paused/unconfigured/closing skips; the `recall/<query>` resource's cards, empty hits, encoding, pagination and main-only access through a running Runtime |
| `tests/speculate.spec.ts` | `rb-speculate` v1: the strict trigger predicate (non-ignore, missing would_accept, multiple triggers, rule not whitelisted/disabled, source not whitelisted, non-observe mode, disabled), per-local-day quota cap, maxConcurrent 1, KV job + stats with no domain-table writes, TTL expiry → discarded(expired), later same-thread accept → useful and discarded_rate, restart active → discarded(restart), runner failure → failed + health error and 3-failure breaker (+ disable/re-enable and manual reset recovery), timeout abort, stop abort, paused/unconfigured/closing/disabled skips, cursor seeding with no historical backfill, the deterministic ≤2KB prefetch runner, and the panel-only settings block + history + `superagent_status.speculate` |
| `tests/master-session.spec.ts` | `pickMasterSessionId`: precedence of config, stored and fallback ids, the retired environment variable is ignored, whether an existing window is adopted, and rejection of the front window as dispatcher |
| `tests/transcript.spec.ts` | P4b read-only transcript: query parsing/limit clamp/explicit errors, dispatcher and Ticket worker ownership (arbitrary, front-window and malformed ids refused before persistence), absent/unreadable/flush-failure answers, summary whitelist and secret redaction versus explicit `full=1`, raw-offset paging and tool-name lookback, and the flush → open(read) → read → close sequence with no writes |
| `tests/session-origin.spec.ts` | Hidden orchestrator and worker Sessions: creation through `ctx.agents.create` with origin `side`, preset mount, workspace attach and live model options, resolvability for prompt delivery, fallback to `sessionController.create` on older hosts, and untouched existing Sessions |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, and a host that stops |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed; `gone` settles as `channelGone` without retries and an ordinary throw retries after the 5 s reply backoff |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery`: idempotent queue/steer/inject delivery, history paging, pending versus consumed (`consumed`/`state`) and durability retries |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries, and the dispatcher/front ids exposed without the removed `masterId` alias |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/front-policy.spec.ts` | The conversation window's runtime whitelist: deny mask over the visible tool surface, install for an existing or later front Agent, refresh for late tools, replacement/release on reload and dispose, `cua_run_code` whitelisted with no local CUA guard or prompt hiding, and other roles left untouched |
| `tests/front-controls.spec.ts` | The conversation window's eight narrow controls: registration on the front Agent only and release on unload, live status/Question/inbox truth, submit and pause without a card, and the owner-confirmation boundary for stop/stop_all/retry/answer (server labels/snapshots, approve, reject, cancel, timeout, unavailable, bad/forged answer, concurrent CONFIRM_PENDING, CONFIRM_STALE, replay without a second card) |
| `tests/front-confirm.spec.ts` | The confirmation helper: the single `userQuestions.ask` approval item built from server constants, strict structured-answer verification, fail-closed handling of a missing service/agent, reject/cancel/timeout/abort/provider errors and forged extra/unknown fields, and one pending confirmation per agent |
| `tests/task-service.spec.ts` | TaskService on a real Runtime/Store/Engine: the internal front Source and Engine→Eval→Policy→Ticket submit under off/observe/auto, paused/setup refusals, idempotency and command conflicts, no-channel reply/ack no-op, answer→delivered→read→report clear plus delivery_failed/re-answer, retry superseding the old Question, pause audit facts, note delivery with idempotent replay, command conflicts, unknown/ended-ticket refusals and HTTP panel note wiring, single-transaction stop/stopAll (rollback, frozen snapshot, truthful quiescence/stopStatus), command audit and static single-writer/retired-mailbox checks |
| `tests/front-wake.spec.ts` | Runtime wiring of FrontBridge: busy front gets zero host deliveries, idle front gets one pointer digest for a ready report or attention question, progress/follow_up relays never wake the front, `superagent_status` reads the same domain truth, workers/master never receive the digest, missing front keeps a scheduled wake with `front_unavailable`, and legacy pending `front` effects are retired and never replayed |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route; Ticket page covers the read-only worker transcript (summary page, per-entry explicit full read, Load more, error state, ended ticket still readable) and the structured note form |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |
| `tests/fault-injection.spec.ts` | Host-level fault injection against real SQLite files: a separate Node process SIGKILLed inside an open write transaction leaves no partial row, the reopened Store reports `PRAGMA integrity_check=ok` and accepts new writes; a child process that commits a `watchdog.raised` flow fact and exits before projection is recovered exactly once by a restarted Store + FrontBridge (one notice, one wake, no repeat after a second restart). `node scripts/fault-injection.mjs` runs this file plus FrontBridge restart/lease recovery, runtime concurrency and Watchdog tick rollback as a five-scenario matrix |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; and `async.ts`.

## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due; retired `front` rows are deleted when the Store opens so they never replay | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `flow_fact` | Append-only domain facts: `seq` monotonic id, unique `event_id`, `kind`, `ticket_id`, `question_id`, `occurred_at` and the JSON fact value (schema version, wake/priority, title/summary, source/coalesce references, small payload) | Engine domain commands through `Store.flow.append` in their transaction |
| `question` | One current Question record per id with its ticket, version, text, status/timestamps; generated `live_ticket` plus a unique index enforces at most one non-terminal Question per Ticket | Engine/domain answer, report, retry and end transactions through `Store.questions` |
| `notice` | FrontBridge's current entry per `(consumer_id, coalesce_key)`: notice id, topic kind, ticket/question pointer, state, revision, must-wake/priority, payload, timestamps | FrontBridge only |
| `wake` | FrontBridge's delivery attempts: wake id, consumer, snapshot of included notice revisions, resolved front session/message id, state, attempts/backoff, lease owner/expiry and timestamps | FrontBridge only |
| `bridge_cursor` | FrontBridge's monotonic folded `flow_fact.seq` per logical consumer | FrontBridge only |
| `command` | Control-command audit/idempotency ledger written only by TaskService (id, tool, actor, target snapshot, decision, status, result, timestamps); P2 FrontBridge never writes it | P3 TaskService |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

The main Session has 14 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session has only `read` and `read_image` from its router preset (plus its own `orchestrator_*` tools). It has no `skill`, shell, or job tools. Host CUA's own-layer `cua_run_code` remains visible but a monotonic guard refuses the call with `CUA_DENIED`, and its `computer-use:dsh-cua` guidance is withheld.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`), a read-only routing preset without shell, job tools, or skills. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or the worker preset chosen from `workerKind` (`dsh-superagent-worker` by default, `dsh-superagent-researcher` for research) for a worker.

Existing main Sessions adopted from `standard` can still contain shell and job tools. The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds; adopted Sessions also get the `ROUTER_TOOLS` mask and the `forbidCua` guard. Reports and job results arrive automatically, so waiting only delays incoming candidates. In that legacy case explicit timeouts still matter: the standard preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has six application tools:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill, todo, subagent and host CUA tools. Workers and their subagents keep `cua_run_code` (listed in `WORK_TOOLS` so the deny mask never hides it) and host CUA's `computer-use:dsh-cua` guidance; the host CUA plugin enforces each call's per-application approval through `userQuestions`, not a local guard. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

P4a moves the role/tool/permission definitions into `src/local/roles/matrix.ts` (re-exported from `src/app/sessions.ts` and `src/app/front-policy.ts` for existing imports): `FRONT_ALLOWED_TOOLS` = personal whitelist + `cua_run_code` + the 8 `superagent_*` controls, with no official `orchestrator_*` administration tools; `WORK_TOOLS` = work tools + 10 read-only MCP lookups (`memory_project/search/read`, `bili_status/search/comments/subtitle/frames/cover/whoami`) + `cua_run_code`; `ROUTER_TOOLS` = `read`/`read_image`. `ROLE_MATRIX` records the CUA policy per role: front, engineer, research, front subagents and worker subagents use host CUA per-application approval (`cuaOffered` true); only the hidden orchestrator lacks CUA (`not-offered-and-guard-denied`, the sole user of `forbidCua`/`hideCuaPrompt`). `Sessions.workerRoleOf` classifies worker roots/subagents as engineer/research/worker-subagent for the skill policy.

Engineer workers use `skill-filesystem.includeDefaultRoots:false` with `customSkillDirs` resolved from the bundle's `baseUrl` to `<this deploy copy>/local-skills`, so the profile and plugins-src copies each read their own tree. The file tree is pinned by `local-skills.manifest.json` (from desktop host `0.3.0-rc.4`; 44 files, 126,179 bytes, per-file sha256 and canonical tree hash) and verified by `SkillPolicy` in `src/local/roles/skills.ts`; on any failure the `skills` health entry becomes `error`, the log records it, worker scopes see zero skills and `Sessions.workOnly` masks the engineer `skill` tool. `installSkillAllowlist` wraps the shared skills registry's `snapshot`/`list`/`get` only for worker scopes: engineer and worker subagents see only approved `dsh-doc`; research and its descendants see zero; front and other scopes are untouched. `tool-skill.excludedSkills` remains the explicit second guard and includes `dsh-upgrade-plugin`, never `dsh-doc`. Both worker presets set `tool-todo.config.reminder: { enabled: false }` explicitly: rc.4's tool-todo reads `config.reminder.enabled` without schema normalisation, and the missing nested default otherwise throws after registration and rolls `todo_write` back (observed in real 22:07/22:09 worker headers before this fix; live re-check is pending the next deploy).

### Conversation window tools

The human-facing conversation window (`frontSessionId`) keeps whatever preset DSH gave it (an already-started Session cannot switch presets). `installFrontPolicy` in `src/app/front-policy.ts` narrows its inherited tools at runtime: for the existing front Agent at plugin start and every later `agent/created` for that Session id, a single `restrict({ deny })` lists the tools visible to `tools.getAll(agent)` (or `schemas(agent)`) that are not in `FRONT_ALLOWED_TOOLS`; the mask is refreshed on `tools/change` and when the Agent starts a turn. Allowed tools that arrive later are never denied. `cua_run_code` is in `FRONT_ALLOWED_TOOLS`: the window keeps host CUA's guidance and has no local CUA guard, so host CUA's own per-application approval decides whether a call runs. A reload or repeated `agent/created` disposes the previous mask (through a process-wide map keyed by the Agent, shared across plugin copies) before computing the new one, and `Runtime.stop` disposes it; other Sessions, including workers and the router, are never addressed.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`. Both roles read `prompts/replies.md`, whose `Human voice on Bilibili comments and DMs` section sets the tone and length of Bilibili replies.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
