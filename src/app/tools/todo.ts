/**
 * Worker `todo_write`: the local implementation of the host's `dsh-tool-todo` contract.
 *
 * rc.4's `@deepseek-ai/dsh-tool-todo` is offered by the worker preset but never registers its tool in a
 * worker's tool list (S8 live probes: `todo_write` is absent from the worker header across restarts, while a
 * standalone cordis mount registers it). The host plugin row stays in the preset; this tool guarantees the
 * worker's planning tool exists. It appends the same `todo/write` session event the host tool appends and
 * reports the same counts.
 */
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Tool } from './tool.ts'

export const TODO_WRITE_NAME = 'todo_write'
export const TODO_STATUSES = ['pending', 'in_progress', 'completed'] as const
export type TodoStatus = (typeof TODO_STATUSES)[number]
export interface TodoItem { content: string; status: TodoStatus }

const TodoListSchema = z.object({
  todos: z.array(z.object({
    content: z.string().describe('What the task is — a short imperative line.'),
    status: z.enum(TODO_STATUSES).describe('pending (not started) | in_progress (now) | completed (done).'),
  }).strict()).describe('The COMPLETE task list, replacing any previous list.'),
}).strict()

/** The worker preset allows several in-progress items (`allowParallelInProgress: true`), matching the host wording. */
export const TODO_WRITE_DESCRIPTION = 'Record and update a task list to plan multi-step work and show progress; skip it for trivial single-step tasks. Add one todo per concrete step before you start. While work remains, keep the todos being worked on `in_progress`, several only when work runs in parallel. Mark each todo `completed` as soon as it is done.'

/** Trim and validate the list like the host tool: non-empty unique content; at most one item by default (parallel is allowed here). */
export function normalizeTodos(raw: readonly { content: string; status: TodoStatus }[]): { todos: TodoItem[]; counts: { pending: number; inProgress: number; completed: number } } {
  const seen = new Set<string>()
  const todos: TodoItem[] = []
  for (const [index, item] of raw.entries()) {
    const content = item.content.trim()
    if (content.length === 0) throw new Error(`todos[${index}].content must be a non-empty string`)
    if (seen.has(content)) throw new Error(`todos[${index}].content duplicates ${JSON.stringify(content)}`)
    seen.add(content)
    todos.push({ content, status: item.status })
  }
  const count = (status: TodoStatus) => todos.filter(todo => todo.status === status).length
  return { todos, counts: { pending: count('pending'), inProgress: count('in_progress'), completed: count('completed') } }
}

/** The worker's `todo_write`: append the `todo/write` event to `agent`'s session and return the list and counts. */
export function todoWriteTool(agent: Pick<Agent, 'session'>): Tool {
  const definition = {
    name: TODO_WRITE_NAME,
    description: TODO_WRITE_DESCRIPTION,
    schema: TodoListSchema,
    execute: async (args: z.infer<typeof TodoListSchema>) => {
      const { todos, counts } = normalizeTodos(args.todos)
      ;(agent.session as unknown as { append: (type: string, data: unknown) => unknown }).append('todo/write', { todos })
      return { todos, counts }
    },
  }
  return definition as unknown as Tool
}
