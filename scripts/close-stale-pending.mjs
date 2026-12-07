// One-time cleanup: close Pending conversations nobody is waiting on.
//
// Before close-on-agent-reply existed, nothing ever moved a conversation
// out of `pending` (the bot hand-off sets it), so the Pending filter
// filled up with chats that had already been answered.
//
// A Pending conversation is closed when ANY of these hold:
//   - the last message is from an agent (we already replied)
//   - the last message is from the bot (customer never answered it)
//   - nothing has happened in the last 7 days
// Anything else (customer wrote last, recently) stays Pending.
//
// Usage (from the repo root, reads .env.local):
//   node scripts/close-stale-pending.mjs            # dry run, prints counts
//   node scripts/close-stale-pending.mjs --apply    # closes them
//
// --apply first writes scripts/pending-cleanup-<date>.json with every id
// it changes. To undo, set those ids back to status 'pending'.

import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'

const apply = process.argv.includes('--apply')
const STALE_DAYS = 7

const env = Object.fromEntries(
  fs
    .readFileSync('.env.local', 'utf8')
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]
    }),
)
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY)

const pending = []
for (let page = 0; ; page++) {
  const { data, error } = await db
    .from('conversations')
    .select('id,last_message_at')
    .eq('status', 'pending')
    .range(page * 1000, page * 1000 + 999)
  if (error) throw error
  pending.push(...data)
  if (data.length < 1000) break
}

const now = Date.now()
const toClose = []
const reasons = { agent_last: 0, bot_last: 0, stale: 0 }
let keep = 0
for (const c of pending) {
  const { data: m, error } = await db
    .from('messages')
    .select('sender_type')
    .eq('conversation_id', c.id)
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) throw error
  const last = m?.[0]?.sender_type ?? 'none'
  const stale = (now - new Date(c.last_message_at).getTime()) / 864e5 > STALE_DAYS
  if (last === 'agent') reasons.agent_last++
  else if (last === 'bot') reasons.bot_last++
  else if (stale) reasons.stale++
  else {
    keep++
    continue
  }
  toClose.push(c.id)
}

console.log({ pending: pending.length, toClose: toClose.length, reasons, staysPending: keep })
if (!apply) {
  console.log('Dry run. Re-run with --apply to close them.')
  process.exit(0)
}

const undoFile = `scripts/pending-cleanup-${new Date().toISOString().slice(0, 10)}.json`
fs.writeFileSync(undoFile, JSON.stringify({ closed_from_pending: toClose }, null, 1))

let closed = 0
for (let i = 0; i < toClose.length; i += 200) {
  const { data, error } = await db
    .from('conversations')
    .update({ status: 'closed' })
    .in('id', toClose.slice(i, i + 200))
    .eq('status', 'pending') // skip anything that changed since we read it
    .select('id')
  if (error) throw error
  closed += data.length
}
console.log(`Closed ${closed}. Undo list: ${undoFile}`)
