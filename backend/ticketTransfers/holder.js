import { query } from '../db.js';

const MAX_HOPS = 20;

// Who holds the ticket `userId` had for this event? A payment started before a handover (open Stripe or
// SumUp checkout, group payment) still names the old holder: follow the handovers to the person who has it now.
// Someone who is registered themselves is always their own holder.
export async function ticketHolder(eventId, userId) {
  let current = userId;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const { rows } = await query(
      `SELECT EXISTS (SELECT 1 FROM registrations WHERE event_id = $1 AND user_id = $2) AS registered,
              (SELECT to_user_id FROM ticket_transfers
               WHERE event_id = $1 AND from_user_id = $2 AND redeemed_at IS NOT NULL
               ORDER BY redeemed_at DESC LIMIT 1) AS next`,
      [eventId, current]
    );
    if (rows[0].registered) return current;
    if (!rows[0].next) return userId;
    current = rows[0].next;
  }
  return userId;
}
