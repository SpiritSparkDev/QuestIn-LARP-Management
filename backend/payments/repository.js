import crypto from 'node:crypto';
import { query, withTransaction } from '../db.js';
import { displayName } from '../displayName.js';
import { logAudit } from '../audit/repository.js';
import { logger } from '../logger.js';
import { baseUrl, sendPaymentReceivedEmail } from '../auth/mailer.js';
import { getEvent } from '../events/repository.js';
import { ticketHolder } from '../ticketTransfers/holder.js';

function mapRegistrationRow(r) {
  return { userId: r.user_id, eventId: r.event_id, amountDueCents: r.amount_due_cents, paidAt: r.paid_at };
}

async function getRegistrationOrThrow(client, eventId, userId) {
  const { rows } = await client.query(
    'SELECT user_id, event_id, amount_due_cents, paid_at FROM registrations WHERE event_id = $1 AND user_id = $2 FOR UPDATE',
    [eventId, userId]
  );
  if (rows.length === 0) {
    const err = new Error('registration not found');
    err.code = 'REGISTRATION_NOT_FOUND';
    throw err;
  }
  return rows[0];
}

export async function setAmountDue(eventId, userId, amountDueCents) {
  const { rows } = await query(
    `UPDATE registrations SET amount_due_cents = $3 WHERE event_id = $1 AND user_id = $2
     RETURNING user_id, event_id, amount_due_cents, paid_at`,
    [eventId, userId, amountDueCents]
  );
  if (rows.length === 0) {
    const err = new Error('registration not found');
    err.code = 'REGISTRATION_NOT_FOUND';
    throw err;
  }
  return mapRegistrationRow(rows[0]);
}

// Sets a per-participant discount and, when this registration has a
// computed list price (price_list_cents, from an event's pricing config),
// recomputes amount_due_cents from it right away -- so an admin granting a
// discount sees the effective amount update immediately without a second
// step. A registration with no list price (event has no pricing configured,
// or the pricing table was exhausted at registration time) leaves
// amount_due_cents untouched: it's whatever the admin already entered
// manually via setAmountDue, and a discount on top of a manual entry isn't
// this function's job.
export async function setDiscount(eventId, userId, discountCents) {
  const { rows } = await query(
    `UPDATE registrations SET
       discount_cents = $3,
       amount_due_cents = CASE WHEN price_list_cents IS NOT NULL THEN GREATEST(price_list_cents + extras_cents + lodging_cents - $3, 0) ELSE amount_due_cents END
     WHERE event_id = $1 AND user_id = $2
     RETURNING user_id, event_id, amount_due_cents, paid_at, discount_cents`,
    [eventId, userId, discountCents]
  );
  if (rows.length === 0) {
    const err = new Error('registration not found');
    err.code = 'REGISTRATION_NOT_FOUND';
    throw err;
  }
  return { ...mapRegistrationRow(rows[0]), discountCents: rows[0].discount_cents };
}

// Orga / VIP registrations: everything free (amount 0, booked as paid without a payment
// row or mail -- no money moved), or a fixed discount in cents on the computed price.
export async function grantComp(eventId, userId, { free = false, discountCents = 0 } = {}) {
  if (!free) return discountCents > 0 ? setDiscount(eventId, userId, discountCents) : null;
  const { rows } = await query(
    `UPDATE registrations SET
       discount_cents = COALESCE(price_list_cents, 0) + extras_cents + lodging_cents,
       amount_due_cents = 0,
       paid_at = COALESCE(paid_at, now())
     WHERE event_id = $1 AND user_id = $2
     RETURNING user_id, event_id, amount_due_cents, paid_at, discount_cents`,
    [eventId, userId]
  );
  if (rows.length === 0) {
    const err = new Error('registration not found');
    err.code = 'REGISTRATION_NOT_FOUND';
    throw err;
  }
  return { ...mapRegistrationRow(rows[0]), discountCents: rows[0].discount_cents };
}

export async function markPaidManually(eventId, userId, confirmedByUserId) {
  let booked = null;
  const result = await withTransaction(async (client) => {
    const registration = await getRegistrationOrThrow(client, eventId, userId);
    if (registration.amount_due_cents == null) {
      const err = new Error('Kein Betrag hinterlegt.');
      err.code = 'NO_AMOUNT_DUE';
      throw err;
    }
    // A double-click on "Als bezahlt markieren", a retried PATCH, or two
    // admin tabs acting on the same registration must not add a second
    // audit-trail row -- same idempotency concern as the Stripe webhook
    // path below, just gated on paid_at instead of provider_reference
    // since manual entries have no unique external reference to conflict on.
    if (registration.paid_at == null) {
      await client.query(
        `INSERT INTO payments (user_id, event_id, method, amount_cents, confirmed_by)
         VALUES ($1, $2, 'bank_transfer', $3, $4)`,
        [userId, eventId, registration.amount_due_cents, confirmedByUserId]
      );
      booked = registration.amount_due_cents;
    }
    const { rows } = await client.query(
      `UPDATE registrations SET paid_at = COALESCE(paid_at, now()) WHERE event_id = $1 AND user_id = $2
       RETURNING user_id, event_id, amount_due_cents, paid_at`,
      [eventId, userId]
    );
    return mapRegistrationRow(rows[0]);
  });
  if (booked !== null) {
    await logAudit({ actorId: confirmedByUserId, action: 'payment.received', subjectUserId: userId, details: { eventId, provider: 'manual', method: 'bank_transfer', amountCents: booked, kind: 'registration' } });
    notifyPaymentReceived(eventId, userId);
  }
  return result;
}

export async function markUnpaid(eventId, userId) {
  const { rows } = await query(
    `UPDATE registrations SET paid_at = NULL, refund_user_id = NULL WHERE event_id = $1 AND user_id = $2
     RETURNING user_id, event_id, amount_due_cents, paid_at`,
    [eventId, userId]
  );
  if (rows.length === 0) {
    const err = new Error('registration not found');
    err.code = 'REGISTRATION_NOT_FOUND';
    throw err;
  }
  return mapRegistrationRow(rows[0]);
}

// Lets a guest (no session, no password) reach Stripe checkout via an
// emailed link instead of the authenticated checkout-session route.
// Re-callable (not single-use): still valid for repeated checkout attempts
// until paid_at is set or it expires, covering abandoned/failed Stripe
// sessions -- mirrors how invitations.expires_at/redeemed_at gate reuse.
export async function setGuestPaymentToken(eventId, userId, ttlMs) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlMs);
  await query(
    'UPDATE registrations SET payment_token = $3, payment_token_expires_at = $4 WHERE event_id = $1 AND user_id = $2',
    [eventId, userId, token, expiresAt]
  );
  return { token, expiresAt };
}

export async function getRegistrationByPaymentToken(token) {
  const { rows } = await query(
    `SELECT event_id, user_id, amount_due_cents, paid_at, payment_token_expires_at, con_payer, con_role
     FROM registrations WHERE payment_token = $1`,
    [token]
  );
  if (rows.length === 0) return null;
  return {
    eventId: rows[0].event_id,
    userId: rows[0].user_id,
    amountDueCents: rows[0].amount_due_cents,
    paidAt: rows[0].paid_at,
    paymentTokenExpiresAt: rows[0].payment_token_expires_at,
    conPayer: rows[0].con_payer,
    conRole: rows[0].con_role,
  };
}

// Called from the Stripe webhook, which Stripe retries on any non-2xx or
// timeout -- ON CONFLICT DO NOTHING on provider_reference plus
// COALESCE(paid_at, now()) makes replays of the exact same event a no-op
// instead of a duplicate payments row or a paid_at that jumps forward.
// PAYMENT LOG: every new payment source (PayPal, a second Stripe flow, ...) must call logPaymentReceived
// with its own `provider` once the payment is booked -- see docs/log-ereignisse.md.
// "Zahlung eingegangen" mail with the way to the ticket. Fire-and-forget: a mail problem must never
// undo or block a booked payment. A managed person without an own address (child, group member) gets
// it at the address of whoever manages them; only people with neither (some guests) get none.
function notifyPaymentReceived(eventId, userId) {
  (async () => {
    try {
      const { rows } = await query(
        `SELECT u.email, u.is_guest, u.first_name, u.last_name, u.nickname, r.payment_token, r.payment_token_expires_at, manager.email AS manager_email
         FROM users u JOIN registrations r ON r.user_id = u.id AND r.event_id = $2
         LEFT JOIN users manager ON manager.id = u.managed_by_user_id AND manager.deactivated_at IS NULL
         WHERE u.id = $1`,
        [userId, eventId]
      );
      const row = rows[0];
      const to = row?.email || row?.manager_email;
      if (!to) {
        logger.info('payment-received mail not sent: no e-mail address', { eventId, userId });
        return;
      }
      const tokenValid = row.payment_token && new Date(row.payment_token_expires_at) > new Date();
      const base = await baseUrl();
      const url = row.is_guest && row.email && tokenValid ? `${base}/guest-payment.html?token=${row.payment_token}` : `${base}/account.html#dashboard`;
      const forName = row.email ? null : displayName({ firstName: row.first_name, lastName: row.last_name, nickname: row.nickname });
      await sendPaymentReceivedEmail(to, { eventName: (await getEvent(eventId))?.name ?? 'Event', url, userId, forName });
    } catch (err) {
      logger.error('failed to send payment-received mail', { error: err.message, eventId, userId });
    }
  })();
}

// Despite the name also books other online providers (`provider`), e.g. SumUp.
export async function recordSuccessfulStripePayment({ eventId, userId, method, amountCents, providerReference, stripePaymentIntentId, provider = 'stripe' }) {
  let recorded = false;
  await withTransaction(async (client) => {
    const { rows: existing } = await client.query(
      'SELECT 1 FROM registrations WHERE event_id = $1 AND user_id = $2',
      [eventId, userId]
    );
    if (existing.length === 0) {
      const err = new Error('registration not found');
      err.code = 'REGISTRATION_NOT_FOUND';
      throw err;
    }
    const { rowCount } = await client.query(
      `INSERT INTO payments (user_id, event_id, method, amount_cents, provider_reference, stripe_payment_intent_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider_reference) WHERE provider_reference IS NOT NULL DO NOTHING`,
      [userId, eventId, method, amountCents, providerReference, stripePaymentIntentId ?? null]
    );
    if (rowCount === 0) return; // already recorded by an earlier delivery of the same webhook event
    await client.query(
      'UPDATE registrations SET paid_at = COALESCE(paid_at, now()) WHERE event_id = $1 AND user_id = $2',
      [eventId, userId]
    );
    recorded = true;
  });
  if (recorded) {
    await logPaymentReceived({ userId, eventId, provider, method, amountCents, reference: providerReference });
    notifyPaymentReceived(eventId, userId);
  }
}

export async function createGroupPayment(eventId, payerId, userIds) {
  const { rows } = await query(
    'INSERT INTO group_payments (event_id, payer_id, user_ids) VALUES ($1, $2, $3) RETURNING id',
    [eventId, payerId, userIds]
  );
  return rows[0].id;
}

// A reported bank group transfer: remembered with its purpose text for the statement reconciliation.
// The same payer selecting the same people again does not add a second row.
export async function rememberGroupTransfer(eventId, payerId, persons, reference) {
  const userIds = persons.map((p) => p.userId).sort();
  await query(
    `INSERT INTO group_payments (event_id, payer_id, user_ids, kind, reference)
     SELECT $1, $2, $3, 'bank', $4
     WHERE NOT EXISTS (SELECT 1 FROM group_payments WHERE event_id = $1 AND payer_id = $2 AND kind = 'bank'
                       AND reference = $4 AND user_ids @> $3::uuid[] AND user_ids <@ $3::uuid[])`,
    [eventId, payerId, userIds, reference]
  );
}

// Books one group payment (provider reference "G:<id>") person by person. Only people still open count;
// the paid amount must cover all of them, otherwise nothing is booked. Returns false when nothing could be
// booked for lack of money / unknown group, true otherwise (also on a replay where everyone is already paid).
export async function recordGroupPayment({ groupPaymentId, method, provider, paidCents, providerReference, stripePaymentIntentId }) {
  const { rows: groups } = await query('SELECT event_id, user_ids FROM group_payments WHERE id = $1', [groupPaymentId]);
  if (groups.length === 0) {
    logger.error('group payment not booked (unknown group payment)', { groupPaymentId, providerReference });
    return false;
  }
  const eventId = groups[0].event_id;
  // Someone may have handed their ticket on since the payment was started.
  const userIds = [...new Set(await Promise.all(groups[0].user_ids.map((id) => ticketHolder(eventId, id))))];
  const { rows: open } = await query(
    'SELECT user_id, amount_due_cents FROM registrations WHERE event_id = $1 AND user_id = ANY($2) AND paid_at IS NULL AND amount_due_cents > 0',
    [eventId, userIds]
  );
  const due = open.reduce((sum, r) => sum + r.amount_due_cents, 0);
  if (paidCents < due) {
    logger.error('group payment not booked (amount below due)', { groupPaymentId, providerReference, paidCents, due });
    return false;
  }
  if (open.length < userIds.length) {
    logger.error('group payment: some people were already paid and are skipped', { groupPaymentId, skipped: userIds.length - open.length });
    // Paid elsewhere in the meantime -> money arrived for them a second time: make it visible for staff.
    // People booked by an earlier delivery of this very payment (replay) are not an overpayment.
    const { rows: skipped } = await query(
      `SELECT r.user_id, r.amount_due_cents FROM registrations r
       WHERE r.event_id = $1 AND r.user_id = ANY($2) AND r.paid_at IS NOT NULL AND r.amount_due_cents > 0
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.provider_reference = $3 || '#' || r.user_id)
         AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'payment.overpaid' AND a.subject_user_id = r.user_id AND a.details->>'groupPaymentId' = $4)`,
      [eventId, userIds, providerReference, String(groupPaymentId)]
    );
    for (const r of skipped) {
      await logAudit({ actorId: null, action: 'payment.overpaid', subjectUserId: r.user_id, details: { eventId, groupPaymentId, provider, amountCents: r.amount_due_cents, reference: providerReference } });
    }
  }
  for (const r of open) {
    await recordSuccessfulStripePayment({
      eventId, userId: r.user_id, method, provider, amountCents: r.amount_due_cents,
      providerReference: `${providerReference}#${r.user_id}`, stripePaymentIntentId,
    });
  }
  return true;
}

// "Ich habe überwiesen": only a flag for staff, it never marks anything paid.
// Returns false if there is nothing to notify about (paid, free, Con-Zahler, no registration).
export async function markTransferNotified(eventId, userId, actorId) {
  const { rows } = await query(
    `UPDATE registrations SET transfer_notified_at = COALESCE(transfer_notified_at, now())
     WHERE event_id = $1 AND user_id = $2 AND paid_at IS NULL AND amount_due_cents > 0 AND NOT con_payer
     RETURNING transfer_notified_at`,
    [eventId, userId]
  );
  if (rows.length === 0) return null;
  await logAudit({ actorId, action: 'payment.transfer_notified', subjectUserId: userId, details: { eventId } });
  return rows[0].transfer_notified_at;
}

// Staff cleared the flag because no money arrived: the person can report again.
export async function clearTransferNotified(eventId, userId, actorId) {
  const { rows } = await query(
    'UPDATE registrations SET transfer_notified_at = NULL WHERE event_id = $1 AND user_id = $2 AND transfer_notified_at IS NOT NULL RETURNING user_id',
    [eventId, userId]
  );
  if (rows.length === 0) return false;
  await logAudit({ actorId, action: 'payment.transfer_reset', subjectUserId: userId, details: { eventId } });
  return true;
}

// Reported transfers that still have no booked payment after `days` days: staff should look at the bank account.
export async function listOverdueTransfers(days = 3) {
  const { rows } = await query(
    `SELECT r.event_id, r.user_id, r.transfer_notified_at, e.name AS event_name, u.first_name, u.last_name, u.nickname
     FROM registrations r JOIN users u ON u.id = r.user_id JOIN events e ON e.id = r.event_id
     WHERE r.transfer_notified_at IS NOT NULL AND r.transfer_notified_at < now() - make_interval(days => $1)
       AND r.paid_at IS NULL AND r.status <> 'cancelled'
     ORDER BY r.transfer_notified_at`,
    [days]
  );
  return rows.map((r) => ({
    eventId: r.event_id,
    userId: r.user_id,
    eventName: r.event_name,
    name: displayName({ firstName: r.first_name, lastName: r.last_name, nickname: r.nickname }),
    notifiedAt: r.transfer_notified_at,
  }));
}

export function logPaymentReceived({ userId, eventId = null, provider, method, amountCents, reference = null, kind = 'registration' }) {
  return logAudit({ actorId: null, action: 'payment.received', subjectUserId: userId, details: { eventId, provider, method, amountCents, reference, kind } });
}

// Everyone with an open balance for an event -- feeds the admin-triggered
// "send payment reminders" action (backend/payments/routes.js). Includes
// enough of the guest-payment-token state that the caller can lazily
// generate one for a guest who doesn't have one yet (e.g. the event only
// got priced after they registered).
export async function listUnpaidRegistrationsForEvent(eventId) {
  const { rows } = await query(
    `SELECT u.id AS user_id, u.email, u.first_name, u.last_name, u.nickname, u.is_guest,
            r.amount_due_cents, r.payment_token, r.payment_token_expires_at
     FROM registrations r JOIN users u ON u.id = r.user_id
     WHERE r.event_id = $1 AND r.amount_due_cents > 0 AND r.paid_at IS NULL`,
    [eventId]
  );
  return rows.map((r) => ({
    userId: r.user_id,
    email: r.email,
    name: displayName({ firstName: r.first_name, lastName: r.last_name, nickname: r.nickname }),
    isGuest: r.is_guest,
    amountDueCents: r.amount_due_cents,
    paymentToken: r.payment_token,
    paymentTokenExpiresAt: r.payment_token_expires_at,
  }));
}

// Refunds the current (not yet refunded) payment for a registration.
// `stripeRefundId` is set by the caller after a successful Stripe API
// refund; omitted entirely for a bank_transfer payment, which is refunded
// outside this system and only booked here. Only one refund action is
// supported per payments row -- a second call on an already-refunded
// payment is rejected rather than accumulating further partial refunds.
export async function refundPayment(eventId, userId, refundAmountCents, { stripeRefundId } = {}) {
  const { rows } = await query(
    `UPDATE payments SET refunded_at = now(), refund_amount_cents = $3, stripe_refund_id = $4
     WHERE id = (
       SELECT id FROM payments WHERE event_id = $1 AND user_id = $2 AND refunded_at IS NULL
       ORDER BY created_at DESC LIMIT 1
     )
     RETURNING id, user_id, event_id, method, amount_cents, refund_amount_cents, refunded_at`,
    [eventId, userId, refundAmountCents, stripeRefundId ?? null]
  );
  if (rows.length === 0) {
    const err = new Error('Keine (nicht bereits erstattete) Zahlung gefunden.');
    err.code = 'ALREADY_REFUNDED';
    throw err;
  }
  const r = rows[0];
  await logAudit({ actorId: null, action: 'payment.refunded', subjectUserId: r.user_id, details: { eventId: r.event_id, method: r.method, amountCents: r.refund_amount_cents } });
  return {
    paymentId: r.id,
    userId: r.user_id,
    eventId: r.event_id,
    method: r.method,
    amountCents: r.amount_cents,
    refundAmountCents: r.refund_amount_cents,
    refundedAt: r.refunded_at,
  };
}
