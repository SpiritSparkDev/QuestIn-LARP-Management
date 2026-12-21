import crypto from 'node:crypto';
import { query } from '../db.js';

// Objection to Rundmails (GDPR Art. 21), per e-mail address, so it also
// covers manually typed addresses and guests without an account. Every
// Rundmail carries the recipient's personal link (mail-optout.html?token=…);
// necessary system mails (password, payment, ticket) are not affected.

const normalize = (email) => String(email ?? '').trim().toLowerCase();

// email -> token, creating a token for every address that has none yet.
export async function optoutTokensFor(emails) {
  const list = [...new Set(emails.map(normalize).filter(Boolean))];
  if (list.length === 0) return new Map();
  await query(
    `INSERT INTO mail_optouts (email, token)
     SELECT * FROM unnest($1::text[], $2::text[])
     ON CONFLICT (email) DO NOTHING`,
    [list, list.map(() => crypto.randomBytes(24).toString('hex'))]
  );
  const { rows } = await query('SELECT email, token FROM mail_optouts WHERE email = ANY($1::text[])', [list]);
  return new Map(rows.map((r) => [r.email, r.token]));
}

export async function optedOutEmails(emails) {
  const list = [...new Set(emails.map(normalize).filter(Boolean))];
  if (list.length === 0) return new Set();
  const { rows } = await query(
    'SELECT email FROM mail_optouts WHERE email = ANY($1::text[]) AND opted_out_at IS NOT NULL', [list]);
  return new Set(rows.map((r) => r.email));
}

// Sets or lifts the objection for the address behind `token`; null for an unknown token.
export async function setOptout(token, optedOut) {
  const { rows } = await query(
    `UPDATE mail_optouts SET opted_out_at = CASE WHEN $2 THEN coalesce(opted_out_at, now()) ELSE NULL END
      WHERE token = $1 RETURNING opted_out_at`,
    [String(token ?? ''), optedOut === true]
  );
  return rows[0] ? { optedOut: rows[0].opted_out_at !== null } : null;
}
