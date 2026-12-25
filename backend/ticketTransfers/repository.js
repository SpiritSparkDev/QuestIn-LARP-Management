import crypto from 'node:crypto';
import { query, withTransaction } from '../db.js';
import { displayName } from '../displayName.js';
import { logger } from '../logger.js';
import { isOffline } from '../appMode.js';
import { logAudit } from '../audit/repository.js';
import { getAppSettings } from '../appSettings/repository.js';
import { encryptFieldBlob } from '../registrationFields.js';
import { flagDiscountCents } from '../events/flagSettings.js';
import { getDelegation } from '../instanceAuthority/repository.js';
import { COUNTED_STATUSES } from '../registrations/capacity.js';
import { maybePromoteFromWaitlist } from '../registrations/repository.js';
import { baseUrl, getTransporterAndFrom, sendTicketGivenEmail, sendTicketReceivedEmail } from '../auth/mailer.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 12;
const STAFF_CON_ROLES = ['orga', 'hilfs_orga'];
const TRANSFERABLE_STATUSES = ['pending', 'confirmed'];

const formatCode = (code) => code.match(/.{4}/g).join('-');
const normalizeCode = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function fail(code, message) {
  return Object.assign(new Error(message), { code, isTransferError: true });
}

async function assertEventOpen(event, settings) {
  if (!settings.ticketTransferEnabled) throw fail('DISABLED', 'Die Ticketweitergabe ist zurzeit nicht aktiviert.');
  if (!event) throw fail('NOT_FOUND', 'Event nicht gefunden.');
  if (isOffline() || await getDelegation(event.id)) throw fail('LOCKED', 'Solange der Check-in offline läuft, lassen sich keine Tickets weitergeben. Bitte wende dich an die Orga.');
  if (!event.is_active || event.past) throw fail('LOCKED', 'Für dieses Event lassen sich keine Tickets mehr weitergeben.');
}

// Throws when this registration can't be handed over (right now).
function assertTransferable(reg, settings) {
  if (!reg) throw fail('NOT_FOUND', 'Du hast für dieses Event kein Ticket.');
  if (STAFF_CON_ROLES.includes(reg.con_role)) throw fail('LOCKED', 'Eine Anmeldung als Orga lässt sich nicht weitergeben.');
  if (settings.childrenEnabled && reg.is_child) throw fail('LOCKED', 'Das Ticket eines Kindes lässt sich nicht weitergeben. Bitte wende dich an die Orga.');
  if (!TRANSFERABLE_STATUSES.includes(reg.status)) throw fail('LOCKED', 'Weitergeben geht nur mit einem festen Platz und vor dem Check-in.');
  if (!reg.paid_at && reg.transfer_notified_at) throw fail('LOCKED', 'Die gemeldete Überweisung ist noch nicht verbucht. Sobald die Orga den Eingang bestätigt hat, lässt sich das Ticket weitergeben.');
  if (reg.fully_refunded) throw fail('LOCKED', 'Die Zahlung für dieses Ticket wurde erstattet. Bitte wende dich an die Orga.');
}

async function loadEvent(run, eventId, { lock = false } = {}) {
  const { rows } = await run(
    `SELECT id, name, event_date, is_active, extras, flag_settings, COALESCE(end_date, event_date) < CURRENT_DATE AS past
     FROM events WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [eventId]);
  return rows[0] ?? null;
}

async function loadRegistration(run, eventId, userId, { lock = false } = {}) {
  const { rows } = await run(
    `SELECT r.*, u.is_child, u.first_name, u.last_name, u.nickname, l.name AS lodging_name,
            ru.first_name AS refund_first_name, ru.last_name AS refund_last_name, ru.nickname AS refund_nickname,
            EXISTS (SELECT 1 FROM payments p WHERE p.user_id = r.user_id AND p.event_id = r.event_id AND p.refunded_at IS NULL) AS has_open_payment,
            pay.method AS payment_method, pay.payer_id,
            COALESCE((SELECT p.refund_amount_cents >= p.amount_cents FROM payments p
                      WHERE p.user_id = r.user_id AND p.event_id = r.event_id ORDER BY p.created_at DESC LIMIT 1), false) AS fully_refunded
     FROM registrations r JOIN users u ON u.id = r.user_id LEFT JOIN event_lodgings l ON l.id = r.lodging_id
     LEFT JOIN users ru ON ru.id = r.refund_user_id
     LEFT JOIN LATERAL (SELECT p.method, COALESCE(p.paid_by_user_id, p.user_id) AS payer_id FROM payments p
                        WHERE p.user_id = r.user_id AND p.event_id = r.event_id AND p.refunded_at IS NULL
                        ORDER BY p.created_at DESC LIMIT 1) pay ON true
     WHERE r.event_id = $1 AND r.user_id = $2${lock ? ' FOR UPDATE OF r' : ''}`, [eventId, userId]);
  return rows[0] ?? null;
}

const personName = (row, prefix = '') => displayName({ firstName: row[`${prefix}first_name`], lastName: row[`${prefix}last_name`], nickname: row[`${prefix}nickname`] });

// Who gets a possible refund once the ticket has changed hands: { to, userId, name, stripe }, or null when nothing was paid.
// `stripe`: 'original' = Stripe pays it back to the recipient's own means of payment, 'transfer' = Stripe would pay the
// wrong person, so the Orga sends the money itself (see POST …/refund), null = not paid through Stripe.
// The giver decides, unless an earlier handover already promised it to somebody else.
function refundTerms(ticket, transfer, receiverId) {
  if (!ticket.paid_at || !(ticket.amount_due_cents > 0)) return null;
  const userId = ticket.refund_user_id ?? (transfer.refund_to === 'receiver' ? receiverId : ticket.user_id);
  const stripe = !ticket.payment_method?.startsWith('stripe_') ? null : ticket.payer_id === userId ? 'original' : 'transfer';
  if (userId === receiverId) return { to: 'receiver', userId, name: null, stripe };
  return userId === ticket.user_id
    ? { to: 'giver', userId, name: personName(ticket), stripe }
    : { to: 'other', userId, name: personName(ticket, 'refund_'), stripe };
}

async function toShare(row) {
  if (!row) return null;
  const code = formatCode(row.code);
  return { code, url: `${await baseUrl()}/account.html?ticket=${code}#anmelden`, refundTo: row.refund_to, createdAt: row.created_at };
}

// A code only counts for the registration it was made for: signing off and on again leaves an old code dead.
const OPEN_CODE_SQL = `SELECT t.id, t.event_id, t.from_user_id, t.code, t.refund_to, t.created_at FROM ticket_transfers t
  JOIN registrations r ON r.event_id = t.event_id AND r.user_id = t.from_user_id AND r.created_at <= t.created_at
  WHERE t.redeemed_at IS NULL`;

export async function getOpenTransfer(eventId, userId) {
  if (!(await getAppSettings()).ticketTransferEnabled) return null;
  const { rows } = await query(`${OPEN_CODE_SQL} AND t.event_id = $1 AND t.from_user_id = $2`, [eventId, userId]);
  return toShare(rows[0]);
}

// Returns the open code of this ticket, or makes one. `refundTo` ('giver' / 'receiver') is stored with it and can
// be changed the same way while the code is open.
export async function createTransfer(eventId, userId, refundTo) {
  if (refundTo !== undefined && !['giver', 'receiver'].includes(refundTo)) throw fail('INVALID', 'refundTo must be giver or receiver');
  const settings = await getAppSettings();
  const row = await withTransaction(async (client) => {
    const run = client.query.bind(client);
    await assertEventOpen(await loadEvent(run, eventId, { lock: true }), settings);
    assertTransferable(await loadRegistration(run, eventId, userId, { lock: true }), settings);
    const { rows: open } = await run(`${OPEN_CODE_SQL} AND t.event_id = $1 AND t.from_user_id = $2`, [eventId, userId]);
    if (open[0]) {
      const { rows } = await run('UPDATE ticket_transfers SET refund_to = COALESCE($2, refund_to) WHERE id = $1 RETURNING code, refund_to, created_at', [open[0].id, refundTo ?? null]);
      return rows[0];
    }
    await run('DELETE FROM ticket_transfers WHERE event_id = $1 AND from_user_id = $2 AND redeemed_at IS NULL', [eventId, userId]);
    const code = Array.from(crypto.randomBytes(CODE_LENGTH), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    const { rows } = await run(
      'INSERT INTO ticket_transfers (event_id, from_user_id, code, refund_to) VALUES ($1, $2, $3, $4) RETURNING code, refund_to, created_at',
      [eventId, userId, code, refundTo ?? 'giver']);
    return rows[0];
  });
  return toShare(row);
}

export async function revokeTransfer(eventId, userId) {
  const { rowCount } = await query('DELETE FROM ticket_transfers WHERE event_id = $1 AND from_user_id = $2 AND redeemed_at IS NULL', [eventId, userId]);
  return rowCount > 0;
}

// Sonderrollen belong to the person, so an unpaid ticket moves by the difference of their discounts.
// A paid ticket stays exactly as paid.
function amountForReceiver(event, ticket, receiverFlags) {
  if (ticket.paid_at || ticket.amount_due_cents == null) return ticket.amount_due_cents;
  const discount = (flags) => flagDiscountCents(event.flag_settings, flags, ticket.price_list_cents);
  return Math.max(0, ticket.amount_due_cents + discount(ticket.flags) - discount(receiverFlags));
}

// Everything the preview and the redemption both check. `lock` = inside the redeeming transaction.
async function loadHandover(run, rawCode, userId, { lock = false } = {}) {
  const settings = await getAppSettings();
  const unknown = () => fail('NOT_FOUND', 'Dieser Code ist ungültig, wurde zurückgezogen oder schon eingelöst.');
  const code = normalizeCode(rawCode);
  if (code.length !== CODE_LENGTH) throw unknown();
  const find = async () => (await run(`${OPEN_CODE_SQL} AND t.code = $1${lock ? ' FOR UPDATE OF t' : ''}`, [code])).rows[0];
  let transfer = await find();
  if (!transfer) throw unknown();
  // The event row is locked first everywhere (as in registerForEvent and createTransfer), so read the code
  // again once we hold it: someone else may have redeemed it meanwhile.
  const event = await loadEvent(run, transfer.event_id, { lock });
  if (lock) transfer = await find();
  if (!transfer) throw unknown();
  await assertEventOpen(event, settings);
  if (transfer.from_user_id === userId) throw fail('OWN_TICKET', 'Das ist dein eigenes Ticket. Gib den Code an die Person weiter, die es übernehmen soll.');
  const ticket = await loadRegistration(run, event.id, transfer.from_user_id, { lock });
  try {
    assertTransferable(ticket, settings);
  } catch {
    // The reason is about the other person's registration or payment; the receiver only learns that it is blocked.
    throw fail('LOCKED', 'Dieses Ticket lässt sich gerade nicht übernehmen. Bitte frag die Person, die es dir geben möchte.');
  }
  const { rows: [receiver] } = await run('SELECT is_child FROM users WHERE id = $1', [userId]);
  if (settings.childrenEnabled && receiver.is_child) throw fail('LOCKED', 'Ein Kind kann kein Ticket übernehmen. Bitte wende dich an die Orga.');
  const own = await loadRegistration(run, event.id, userId, { lock });
  if (own) {
    if (STAFF_CON_ROLES.includes(own.con_role) && own.status !== 'cancelled') throw fail('HAS_TICKET', 'Du bist für dieses Event schon als Orga angemeldet.');
    if (['confirmed', 'checked_in', 'checked_out'].includes(own.status) || (own.status !== 'cancelled' && own.paid_at)) {
      throw fail('HAS_TICKET', 'Du hast für dieses Event schon ein eigenes Ticket.');
    }
    if (own.has_open_payment || own.transfer_notified_at) {
      throw fail('HAS_TICKET', 'Für deine eigene Anmeldung gibt es schon eine Zahlung oder eine gemeldete Überweisung. Bitte kläre das zuerst mit der Orga.');
    }
  }
  const needsWaiver = Boolean(settings.waiverText) && own?.waiver_version_accepted !== settings.waiverVersion;
  return { transfer, event, ticket, own, settings, needsWaiver, refund: refundTerms(ticket, transfer, userId), amountDueCents: amountForReceiver(event, ticket, own?.flags ?? []) };
}

export async function previewTransfer(code, userId) {
  const { event, ticket, own, settings, needsWaiver, refund, amountDueCents } = await loadHandover(query, code, userId);
  return {
    eventId: event.id,
    eventName: event.name,
    eventDate: event.event_date,
    giverName: personName(ticket),
    conRole: ticket.con_role,
    status: ticket.status,
    paid: Boolean(ticket.paid_at),
    refund: refund && { to: refund.to, name: refund.name, stripe: refund.stripe },
    conPayer: ticket.con_payer,
    amountDueCents,
    extras: Object.entries(ticket.extras ?? {}).map(([id, quantity]) => ({ quantity, name: event.extras?.find((e) => e.id === id)?.name ?? 'Extra' })),
    lodgingName: ticket.lodging_name,
    ownRegistration: own ? { status: own.status, conRole: own.con_role } : null,
    needsWaiver,
    waiverText: needsWaiver ? settings.waiverText : null,
  };
}

// Moves the ticket: place, status, role, price, booked extras/lodging and payments go to the receiver.
// Personal things (character, answers, Sonderrollen, NSC dialog) never do; the receiver keeps their own
// from an open registration they already had, which this ticket replaces.
export async function redeemTransfer(code, userId, { waiverAccepted = false, refundTo } = {}) {
  const result = await withTransaction(async (client) => {
    const run = client.query.bind(client);
    const { transfer, event, ticket, own, settings, needsWaiver, refund, amountDueCents } = await loadHandover(run, code, userId, { lock: true });
    if (needsWaiver && waiverAccepted !== true) throw fail('WAIVER_REQUIRED', 'Bitte stimme den AGB und der Einverständniserklärung zu.');
    // The receiver agrees to what the preview showed; the giver may have changed it (or paid) since.
    if (refund && refundTo !== refund.to) throw fail('TERMS_CHANGED', 'Die Angaben zum Ticket haben sich geändert. Bitte prüfe sie noch einmal.');
    const giverId = transfer.from_user_id;

    if (!own) {
      await run('INSERT INTO registrations (user_id, event_id, con_role, registration_data_enc) VALUES ($1, $2, $3, $4)',
        [userId, event.id, ticket.con_role, encryptFieldBlob({})]);
    }
    await run(
      `UPDATE registrations mine SET
         status = t.status, con_role = t.con_role, con_payer = t.con_payer,
         price_group = t.price_group, price_tier = t.price_tier, price_list_cents = t.price_list_cents,
         discount_cents = t.discount_cents, amount_due_cents = $4, paid_at = t.paid_at,
         extras = t.extras, extras_cents = t.extras_cents,
         lodging_id = t.lodging_id, lodging_cents = t.lodging_cents, lodging_details = t.lodging_details,
         character_id = CASE WHEN mine.con_role = t.con_role THEN mine.character_id END,
         nsc_data = CASE WHEN mine.con_role = t.con_role THEN mine.nsc_data ELSE '{}'::jsonb END,
         nsc_available = mine.nsc_available AND t.con_role = 'sc',
         nsc_character_id = CASE WHEN t.con_role = 'sc' THEN mine.nsc_character_id END,
         waitlisted_at = NULL, waitlisted_by_lock = false, transfer_notified_at = NULL,
         payment_token = NULL, payment_token_expires_at = NULL, unpaid_reminders_sent = 0, deadline_mail_for = NULL,
         checked_in_at = NULL, checked_out_at = NULL,
         waiver_version_accepted = CASE WHEN $5::boolean THEN $6::int ELSE mine.waiver_version_accepted END,
         waiver_accepted_at = CASE WHEN $5::boolean THEN now() ELSE mine.waiver_accepted_at END,
         refund_user_id = $7
       FROM registrations t
       WHERE mine.event_id = $1 AND mine.user_id = $2 AND t.event_id = $1 AND t.user_id = $3`,
      [event.id, userId, giverId, amountDueCents, needsWaiver, settings.waiverVersion, refund && refund.userId !== userId ? refund.userId : null]);
    await run('UPDATE payments SET user_id = $2, paid_by_user_id = NULLIF(COALESCE(paid_by_user_id, user_id), $2) WHERE event_id = $1 AND user_id = $3', [event.id, userId, giverId]);
    await run('DELETE FROM registrations WHERE event_id = $1 AND user_id = $2', [event.id, giverId]);
    // A code the receiver had made for their old registration must not give away the ticket they just got.
    await run('DELETE FROM ticket_transfers WHERE event_id = $1 AND from_user_id = $2 AND redeemed_at IS NULL', [event.id, userId]);
    await run('UPDATE ticket_transfers SET code = NULL, to_user_id = $2, redeemed_at = now() WHERE id = $1', [transfer.id, userId]);
    return {
      eventId: event.id, eventName: event.name, giverId, conRole: ticket.con_role, status: ticket.status,
      paid: Boolean(ticket.paid_at), refund, freedPlace: COUNTED_STATUSES.includes(own?.status),
    };
  });
  await logAudit({ actorId: userId, action: 'registration.transferred', subjectUserId: result.giverId, details: { eventId: result.eventId, eventName: result.eventName, toUserId: userId, paid: result.paid, ...(result.refund ? { refundTo: result.refund.to, refundUserId: result.refund.userId, refundName: result.refund.name } : {}) } });
  notifyTransferred(result, userId);
  // The receiver's own open registration had a place of its own, which is free now.
  if (result.freedPlace) await maybePromoteFromWaitlist(result.eventId);
  return { eventId: result.eventId, eventName: result.eventName, conRole: result.conRole, status: result.status, paid: result.paid };
}

// Fire-and-forget like the other registration mails; never throws.
function notifyTransferred({ eventName, giverId, paid, refund }, receiverId) {
  (async () => {
    try {
      const { rows } = await query('SELECT id, email, first_name, last_name, nickname FROM users WHERE id = ANY($1::uuid[])', [[giverId, receiverId]]);
      const person = (id) => rows.find((r) => r.id === id);
      const nameOf = (r) => personName(r ?? {});
      const [giver, receiver] = [person(giverId), person(receiverId)];
      const refundName = refund ? refund.name ?? nameOf(receiver) : '';
      const refundInfo = { refundName, stripeOriginal: refund?.stripe === 'original', stripeTransfer: refund?.stripe === 'transfer' };
      const transport = await getTransporterAndFrom();
      if (giver?.email) await sendTicketGivenEmail(giver.email, { eventName, receiverName: nameOf(receiver), ...refundInfo, userId: giverId }, transport);
      if (receiver?.email) await sendTicketReceivedEmail(receiver.email, { eventName, giverName: nameOf(giver), paid, ...refundInfo, userId: receiverId }, transport);
    } catch (err) {
      logger.error('failed to send ticket transfer notification', { error: err.message, giverId, receiverId });
    }
  })();
}
