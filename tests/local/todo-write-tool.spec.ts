/** The worker's local todo_write: trims/validates the list like the host tool and appends `todo/write` to the session. */
import { describe, expect, it } from 'vitest'
import { normalizeTodos, todoWriteTool, TODO_WRITE_NAME } from '../../src/app/tools/todo.ts'

describe('worker todo_write tool', () => {
  it('normalizes the list, counts the states and appends todo/write to the agent session', async () => {
    const appended: { type: string; data: unknown }[] = []
    const agent = { session: { append: (type: string, data: unknown) => { appended.push({ type, data }); return {} } } }
    const tool = todoWriteTool(agent as never)
    expect(tool.name).toBe(TODO_WRITE_NAME)
    const result = await tool.execute({
      todos: [{ content: '  step one ', status: 'in_progress' }, { content: 'step two', status: 'pending' }, { content: 'step one done', status: 'completed' }],
    }, new AbortController().signal)
    expect(result).toEqual({
      todos: [{ content: 'step one', status: 'in_progress' }, { content: 'step two', status: 'pending' }, { content: 'step one done', status: 'completed' }],
      counts: { pending: 1, inProgress: 1, completed: 1 },
    })
    expect(appended).toEqual([{ type: 'todo/write', data: { todos: (result as { todos: unknown }).todos } }])
  })
  it('rejects blank and duplicate content', () => {
    expect(() => normalizeTodos([{ content: '   ', status: 'pending' }])).toThrow(/non-empty/)
    expect(() => normalizeTodos([{ content: 'same', status: 'pending' }, { content: ' same ', status: 'completed' }])).toThrow(/duplicates/)
  })
})
