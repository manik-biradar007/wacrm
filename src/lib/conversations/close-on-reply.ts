import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Close a conversation because a human agent replied to it.
 *
 * Status semantics this keeps true:
 *   - open    → the customer wrote last and is waiting for us
 *   - pending → a bot hand-off asked for a human and nobody has replied yet
 *   - closed  → an agent has replied; nothing is waiting on us
 *
 * Before this existed, nothing ever moved a conversation out of `pending`
 * (the flow hand-off node sets it, an agent reply left it alone), so the
 * Pending filter filled up with chats the team had already answered and
 * agents had to close each one by hand.
 *
 * A customer writing again re-opens the thread (see `reopen.ts`), so a
 * closed chat never hides a new message.
 *
 * Only call this for human-agent sends. Bot, flow and AI auto-replies are
 * persisted by other code paths (`sender_type = 'bot'`) and must NOT close
 * a conversation — a bot menu answering a customer is not "handled".
 */
export async function closeConversationOnAgentReply(
  db: SupabaseClient,
  conversationId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('conversations')
    .update({ status: 'closed', updated_at: new Date().toISOString() })
    .eq('id', conversationId)
    // Gated in SQL, not read-then-write: an already-closed row is left
    // untouched (no redundant write / realtime event), and a customer
    // message that re-opened the thread between our send and this update
    // is the only thing that could race us — it can't be un-closed by a
    // stale read because we never read the status here.
    .in('status', ['open', 'pending'])
    .select('id')

  if (error) {
    // Best-effort: the message is already sent and saved. Failing the
    // whole send over a status flip would make the agent resend and the
    // customer receive a duplicate.
    console.error('Error closing conversation after agent reply:', error)
    return false
  }

  return (data?.length ?? 0) > 0
}
