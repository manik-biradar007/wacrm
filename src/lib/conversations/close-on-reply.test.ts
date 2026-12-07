import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { closeConversationOnAgentReply } from './close-on-reply'

/**
 * An agent reply must move open/pending threads to closed — otherwise the
 * Pending filter keeps listing chats the team has already answered.
 */

interface Recorded {
  table: string
  payload: Record<string, unknown> | null
  filters: [string, unknown][]
}

/** Chainable stub shaped like the bit of postgrest this touches. */
function stubClient(
  result: { data: { id: string }[] | null; error: { message: string } | null },
) {
  const calls: Recorded[] = []

  const client = {
    from(table: string) {
      const rec: Recorded = { table, payload: null, filters: [] }
      calls.push(rec)
      const builder = {
        update(payload: Record<string, unknown>) {
          rec.payload = payload
          return builder
        },
        eq(column: string, value: unknown) {
          rec.filters.push([column, value])
          return builder
        },
        in(column: string, value: unknown) {
          rec.filters.push([column, value])
          return builder
        },
        select() {
          return builder
        },
        then(onFulfilled: (v: typeof result) => unknown) {
          return Promise.resolve(result).then(onFulfilled)
        },
      }
      return builder
    },
  }

  return { client: client as unknown as SupabaseClient, calls }
}

describe('closeConversationOnAgentReply', () => {
  it('closes the conversation and reports it changed', async () => {
    const { client, calls } = stubClient({ data: [{ id: 'conv-1' }], error: null })

    const closed = await closeConversationOnAgentReply(client, 'conv-1')

    expect(closed).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].table).toBe('conversations')
    expect(calls[0].payload).toMatchObject({ status: 'closed' })
    expect(calls[0].payload).toHaveProperty('updated_at')
  })

  it('only touches open and pending rows (gated in SQL)', async () => {
    const { client, calls } = stubClient({ data: [{ id: 'conv-1' }], error: null })

    await closeConversationOnAgentReply(client, 'conv-1')

    expect(calls[0].filters).toEqual([
      ['id', 'conv-1'],
      ['status', ['open', 'pending']],
    ])
  })

  it('reports false when the row was already closed (nothing updated)', async () => {
    const { client } = stubClient({ data: [], error: null })

    expect(await closeConversationOnAgentReply(client, 'conv-1')).toBe(false)
  })

  it('swallows a failed update so the send still succeeds', async () => {
    // Throwing here would fail a send that already reached the customer,
    // and the agent would retry → duplicate message.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = stubClient({
      data: null,
      error: { message: 'permission denied' },
    })

    await expect(closeConversationOnAgentReply(client, 'conv-1')).resolves.toBe(
      false,
    )

    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
