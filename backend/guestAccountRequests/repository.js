import { query } from '../db.js';

export async function createAccountRequest({ userId, method, contact = null, handled = false }) {
  const { rows } = await query(
    `INSERT INTO guest_account_requests (user_id, method, contact, privacy_accepted_at, handled_at)
     VALUES ($1, $2, $3, now(), CASE WHEN $4 THEN now() END)
     RETURNING id, method, contact, created_at, handled_at`,
    [userId, method, contact, handled]
  );
  return toRequest(rows[0]);
}

// The newest request of a person that the Orga still has to act on.
export async function getOpenAccountRequest(userId) {
  const { rows } = await query(
    `SELECT id, method, contact, created_at, handled_at FROM guest_account_requests
     WHERE user_id = $1 AND handled_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  return rows[0] ? toRequest(rows[0]) : null;
}

export async function listOpenAccountRequests(userIds) {
  const { rows } = await query(
    `SELECT DISTINCT ON (user_id) user_id, id, method, contact, created_at, handled_at FROM guest_account_requests
     WHERE user_id = ANY($1::uuid[]) AND handled_at IS NULL ORDER BY user_id, created_at DESC`,
    [userIds]
  );
  return new Map(rows.map((r) => [r.user_id, toRequest(r)]));
}

// Called when the conversion link was created: the wish is taken care of.
export async function markAccountRequestsHandled(userId) {
  await query('UPDATE guest_account_requests SET handled_at = now() WHERE user_id = $1 AND handled_at IS NULL', [userId]);
}

function toRequest(row) {
  return { id: row.id, method: row.method, contact: row.contact, createdAt: row.created_at, handledAt: row.handled_at };
}
