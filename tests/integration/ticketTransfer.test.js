import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestServer } from '../testServer.js';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
  || 'postgres://app:app@localhost:5433/pakyrion_test';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
delete process.env.SMTP_HOST;

const { runMigrations } = await import('../../db/migrate.js');
await runMigrations();
const { seedGroups } = await import('../../db/seedGroups.js');
await seedGroups();
const { query, closePool } = await import('../../backend/db.js');
const { createSession } = await import('../../backend/auth/sessions.js');
const { setAppSettings } = await import('../../backend/appSettings/repository.js');
const { recordSuccessfulStripePayment, recordGroupPayment, createGroupPayment } = await import('../../backend/payments/repository.js');
const { ticketHolder } = await import('../../backend/ticketTransfers/holder.js');
const { resetRateLimits } = await import('../../backend/middleware/rateLimit.js');

beforeEach(async () => {
  resetRateLimits();
  await setAppSettings({ ticketTransferEnabled: true, waitlistAutoPromote: true, waiverText: '' });
});
after(async () => {
  await setAppSettings({ ticketTransferEnabled: false, waiverText: '' });
  await closePool();
});

async function makeUser(name = 'Test') {
  const { rows } = await query(
    "INSERT INTO users (email, first_name, last_name, group_id, email_verified) VALUES ($1, $2, 'Ticket', (SELECT id FROM groups WHERE key = 'mitglied'), true) RETURNING id",
    [`ticket-${crypto.randomUUID()}@example.com`, name]);
  const session = await createSession(rows[0].id);
  return { id: rows[0].id, cookie: `session=${session.token}` };
}
async function makeEvent({ capacity = null, date = '2099-08-01', flagSettings = {} } = {}) {
  const { rows } = await query(
    "INSERT INTO events (name, event_date, is_active, capacity, flag_settings) VALUES ('Ticket Con', $1, true, $2, $3) RETURNING id",
    [date, capacity, JSON.stringify(flagSettings)]);
  return rows[0].id;
}
async function makeRegistration(eventId, user, fields = {}) {
  const row = { user_id: user.id, event_id: eventId, con_role: 'sc', status: 'confirmed', ...fields };
  const keys = Object.keys(row);
  await query(`INSERT INTO registrations (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
}
const makeCharacter = async (user) => (await query("INSERT INTO characters (user_id, name, data) VALUES ($1, 'Held', '{}') RETURNING id", [user.id])).rows[0].id;
const registration = async (eventId, user) => (await query('SELECT * FROM registrations WHERE event_id = $1 AND user_id = $2', [eventId, user.id])).rows[0];
const paid = { amount_due_cents: 9000, price_list_cents: 9000, paid_at: new Date() };

const withApi = (fn) => withTestServer((port) => fn(async (method, path, user, body) => {
  const res = await fetch(`http://localhost:${port}${path}`, {
    method, headers: { Cookie: user.cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}));
async function makeCode(api, eventId, user) {
  const res = await api('POST', `/events/${eventId}/ticket-transfer`, user, {});
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.transfer.code;
}

test('a paid ticket moves to a waitlisted person, past the queue, and stays paid', async () => {
  await withApi(async (api) => {
    const [giver, receiver, queued] = [await makeUser('Anna'), await makeUser('Ben'), await makeUser('Cem')];
    const eventId = await makeEvent({ capacity: 1 });
    await makeRegistration(eventId, giver, { ...paid, character_id: await makeCharacter(giver), payment_token: crypto.randomUUID() });
    await query("INSERT INTO payments (user_id, event_id, method, amount_cents) VALUES ($1, $2, 'bank_transfer', 9000)", [giver.id, eventId]);
    await query("INSERT INTO nsc_dialog_messages (event_id, user_id, author_side, body) VALUES ($1, $2, 'player', 'privat')", [eventId, giver.id]);
    await makeRegistration(eventId, queued, { status: 'waitlisted', created_at: new Date('2020-01-01') });
    const characterId = await makeCharacter(receiver);
    await makeRegistration(eventId, receiver, { status: 'waitlisted', character_id: characterId, amount_due_cents: 12000 });

    const code = await makeCode(api, eventId, giver);
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(await makeCode(api, eventId, giver), code, 'asking again shows the same code');
    const preview = await api('POST', '/ticket-transfers/preview', receiver, { code: code.toLowerCase().replaceAll('-', ' ') });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.paid, true);
    assert.equal(preview.body.ownRegistration.status, 'waitlisted');

    assert.deepEqual(preview.body.refund, { to: 'giver', name: 'Anna Ticket', stripe: null });
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).body.code, 'TERMS_CHANGED', 'the refund terms have to be confirmed');
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code, refundTo: 'giver' })).status, 200);
    assert.equal(await registration(eventId, giver), undefined);
    const mine = await registration(eventId, receiver);
    assert.equal(mine.status, 'confirmed');
    assert.ok(mine.paid_at);
    assert.equal(mine.amount_due_cents, 9000);
    assert.equal(mine.character_id, characterId, 'the receiver keeps their own character');
    assert.equal(mine.payment_token, null);
    assert.equal((await registration(eventId, queued)).status, 'waitlisted', 'nobody else moves up');
    const { rows: payments } = await query('SELECT user_id FROM payments WHERE event_id = $1', [eventId]);
    assert.deepEqual(payments, [{ user_id: receiver.id }]);
    assert.equal(mine.refund_user_id, giver.id);
    const { rows: messages } = await query('SELECT 1 FROM nsc_dialog_messages WHERE event_id = $1', [eventId]);
    assert.equal(messages.length, 0, 'the private dialog does not move');
    const { rows: audit } = await query("SELECT actor_id, details FROM audit_log WHERE action = 'registration.transferred' AND subject_user_id = $1", [giver.id]);
    assert.equal(audit[0].actor_id, receiver.id);

    assert.equal((await api('POST', '/ticket-transfers/redeem', queued, { code })).status, 404, 'a code works once');
  });
});

test('someone without a registration gets the role but no character of the giver', async () => {
  await withApi(async (api) => {
    const [giver, receiver] = [await makeUser(), await makeUser()];
    const eventId = await makeEvent();
    await makeRegistration(eventId, giver, { status: 'pending', amount_due_cents: 5000, character_id: await makeCharacter(giver) });
    const code = await makeCode(api, eventId, giver);
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).status, 200);
    const mine = await registration(eventId, receiver);
    assert.equal(mine.status, 'pending');
    assert.equal(mine.character_id, null);
    assert.equal(mine.amount_due_cents, 5000);
    assert.equal(mine.paid_at, null);
    const list = await api('GET', '/registrations', receiver);
    assert.equal(list.body[0].conRole, 'sc');
  });
});

test('the place of the receiver\'s own open registration goes to the waitlist', async () => {
  await withApi(async (api) => {
    const [giver, receiver, queued] = [await makeUser(), await makeUser(), await makeUser()];
    const eventId = await makeEvent({ capacity: 2 });
    await makeRegistration(eventId, giver, paid);
    await makeRegistration(eventId, receiver, { status: 'pending', con_role: 'nsc', character_id: await makeCharacter(receiver) });
    await makeRegistration(eventId, queued, { status: 'waitlisted' });
    const oldCode = await makeCode(api, eventId, receiver);
    const code = await makeCode(api, eventId, giver);
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code, refundTo: 'giver' })).status, 200);
    const mine = await registration(eventId, receiver);
    assert.equal(mine.con_role, 'sc');
    assert.equal(mine.character_id, null, 'the NSC character does not become an SC');
    assert.equal((await registration(eventId, queued)).status, 'pending');
    assert.equal((await api('POST', '/ticket-transfers/preview', giver, { code: oldCode })).status, 404, 'a code for the replaced registration is dead');
  });
});

test('codes die with revocation, sign-off and re-registration; own and second tickets are refused', async () => {
  await withApi(async (api) => {
    const [giver, receiver, holder] = [await makeUser(), await makeUser(), await makeUser()];
    const eventId = await makeEvent();
    await makeRegistration(eventId, giver, { status: 'pending' });
    await makeRegistration(eventId, holder);
    let code = await makeCode(api, eventId, giver);
    assert.equal((await api('POST', '/ticket-transfers/preview', giver, { code })).body.code, 'OWN_TICKET');
    assert.equal((await api('POST', '/ticket-transfers/redeem', holder, { code })).body.code, 'HAS_TICKET');
    assert.equal((await api('DELETE', `/events/${eventId}/ticket-transfer`, giver)).body.revoked, true);
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).status, 404);

    code = await makeCode(api, eventId, giver);
    assert.equal((await api('DELETE', `/events/${eventId}/register`, giver)).status, 200);
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).status, 404);
    await makeRegistration(eventId, giver, paid);
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).status, 404);
    assert.equal((await api('GET', `/events/${eventId}/ticket-transfer`, giver)).body.transfer, null);
  });
});

test('tickets that can not be handed over', async () => {
  await withApi(async (api) => {
    const eventId = await makeEvent();
    for (const fields of [
      { status: 'waitlisted' }, { status: 'checked_in' }, { status: 'cancelled' }, { con_role: 'orga' },
      { amount_due_cents: 5000, transfer_notified_at: new Date() },
    ]) {
      const user = await makeUser();
      await makeRegistration(eventId, user, fields);
      assert.equal((await api('POST', `/events/${eventId}/ticket-transfer`, user, {})).status, 409, JSON.stringify(fields));
    }
    const refunded = await makeUser();
    await makeRegistration(eventId, refunded, paid);
    await query("INSERT INTO payments (user_id, event_id, method, amount_cents, refunded_at, refund_amount_cents) VALUES ($1, $2, 'bank_transfer', 9000, now(), 9000)", [refunded.id, eventId]);
    assert.equal((await api('POST', `/events/${eventId}/ticket-transfer`, refunded, {})).status, 409);
    const past = await makeEvent({ date: '2020-01-01' });
    const user = await makeUser();
    await makeRegistration(past, user);
    assert.equal((await api('POST', `/events/${past}/ticket-transfer`, user, {})).status, 409);
    assert.equal((await api('POST', `/events/${eventId}/ticket-transfer`, await makeUser(), {})).status, 404);
  });
});

test('add-on off: no code, no redemption, existing codes sleep', async () => {
  await withApi(async (api) => {
    const [giver, receiver] = [await makeUser(), await makeUser()];
    const eventId = await makeEvent();
    await makeRegistration(eventId, giver);
    const code = await makeCode(api, eventId, giver);
    await setAppSettings({ ticketTransferEnabled: false });
    assert.equal((await api('POST', `/events/${eventId}/ticket-transfer`, giver, {})).body.code, 'DISABLED');
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).body.code, 'DISABLED');
    assert.equal((await api('GET', '/account', giver)).body.ticketTransferEnabled, false);
    await setAppSettings({ ticketTransferEnabled: true });
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).status, 200);
  });
});

test('the receiver has to accept the waiver', async () => {
  await withApi(async (api) => {
    const [giver, receiver] = [await makeUser(), await makeUser()];
    const eventId = await makeEvent();
    await makeRegistration(eventId, giver);
    await setAppSettings({ waiverText: `AGB ${crypto.randomUUID()}` });
    const code = await makeCode(api, eventId, giver);
    assert.equal((await api('POST', '/ticket-transfers/preview', receiver, { code })).body.needsWaiver, true);
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code })).body.code, 'WAIVER_REQUIRED');
    assert.ok(await registration(eventId, giver));
    assert.equal((await api('POST', '/ticket-transfers/redeem', receiver, { code, waiverAccepted: true })).status, 200);
    assert.ok((await registration(eventId, receiver)).waiver_accepted_at);
  });
});

test('Sonderrollen stay with the person: an unpaid amount loses their discount', async () => {
  await withApi(async (api) => {
    const [giver, receiver] = [await makeUser(), await makeUser()];
    const eventId = await makeEvent({ flagSettings: { Ersthelfer: { discount: { type: 'amount', value: 2000 } } } });
    await makeRegistration(eventId, giver, { status: 'pending', flags: ['Ersthelfer'], price_list_cents: 9000, amount_due_cents: 7000 });
    const code = await makeCode(api, eventId, giver);
    assert.equal((await api('POST', '/ticket-transfers/preview', receiver, { code })).body.amountDueCents, 9000);
    await api('POST', '/ticket-transfers/redeem', receiver, { code });
    const mine = await registration(eventId, receiver);
    assert.equal(mine.amount_due_cents, 9000);
    assert.deepEqual(mine.flags, []);
  });
});

test('two people redeeming at once: exactly one gets the ticket', async () => {
  await withApi(async (api) => {
    const [giver, a, b] = [await makeUser(), await makeUser(), await makeUser()];
    const eventId = await makeEvent();
    await makeRegistration(eventId, giver, paid);
    const code = await makeCode(api, eventId, giver);
    const results = await Promise.all([a, b].map((u) => api('POST', '/ticket-transfers/redeem', u, { code, refundTo: 'giver' })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
    const { rows } = await query('SELECT count(*)::int AS n FROM registrations WHERE event_id = $1', [eventId]);
    assert.equal(rows[0].n, 1);
  });
});

test('a payment started before the handover finds the new holder', async () => {
  await withApi(async (api) => {
    const [first, second, third] = [await makeUser(), await makeUser(), await makeUser()];
    const eventId = await makeEvent();
    await makeRegistration(eventId, first, { amount_due_cents: 5000 });
    const groupPaymentId = await createGroupPayment(eventId, first.id, [first.id]);
    await api('POST', '/ticket-transfers/redeem', second, { code: await makeCode(api, eventId, first) });
    await api('POST', '/ticket-transfers/redeem', third, { code: await makeCode(api, eventId, second) });
    assert.equal(await ticketHolder(eventId, first.id), third.id);
    assert.equal(await ticketHolder(eventId, third.id), third.id);
    assert.equal(await recordGroupPayment({ groupPaymentId, method: 'sumup', provider: 'sumup', paidCents: 5000, providerReference: `t:${crypto.randomUUID()}` }), true);
    assert.ok((await registration(eventId, third)).paid_at);
    await assert.rejects(recordSuccessfulStripePayment({ eventId, userId: first.id, method: 'sumup', amountCents: 1, providerReference: crypto.randomUUID() }), { code: 'REGISTRATION_NOT_FOUND' });
  });
});

test('the giver decides who gets a refund; it is kept over further handovers and binds Stripe refunds', async () => {
  await withApi(async (api) => {
    const [a, b, c] = [await makeUser('Anna'), await makeUser('Ben'), await makeUser('Cem')];
    const staff = await makeUser('Chef');
    await query("UPDATE users SET group_id = (SELECT id FROM groups WHERE key = 'admin') WHERE id = $1", [staff.id]);
    const eventId = await makeEvent();
    await makeRegistration(eventId, a, paid);
    await query("INSERT INTO payments (user_id, event_id, method, amount_cents, stripe_payment_intent_id) VALUES ($1, $2, 'stripe_card', 9000, 'pi_x')", [a.id, eventId]);
    const give = (user, refundTo) => api('POST', `/events/${eventId}/ticket-transfer`, user, { refundTo });
    assert.equal((await give(a, 'nobody')).status, 400);
    const first = (await give(a, 'giver')).body.transfer;
    const changed = (await give(a, 'receiver')).body.transfer;
    assert.equal(changed.code, first.code, 'the choice can change while the code is open');
    assert.equal(changed.refundTo, 'receiver');
    const refundShown = async () => (await api('POST', '/ticket-transfers/preview', b, { code: first.code })).body.refund;
    assert.equal((await refundShown()).stripe, 'transfer');
    await give(a, 'giver');
    assert.equal((await refundShown()).stripe, 'original');
    await give(a, 'receiver');
    assert.equal((await api('POST', '/ticket-transfers/redeem', b, { code: first.code, refundTo: 'giver' })).body.code, 'TERMS_CHANGED');
    assert.equal((await api('POST', '/ticket-transfers/redeem', b, { code: first.code, refundTo: 'receiver' })).status, 200);
    assert.equal((await registration(eventId, b)).refund_user_id, null);

    // Ben is owed the refund, Anna paid: no automatic Stripe refund.
    const refund = (body) => api('POST', `/events/${eventId}/registrations/${b.id}/refund`, staff, body);
    const refused = await refund({});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'REFUND_RECIPIENT');
    assert.match(refused.body.error, /Ben/);
    const listed = (await api('GET', `/events/${eventId}/participants`, staff)).body;
    const row = (Array.isArray(listed) ? listed : listed.participants).find((p) => p.userId === b.id);
    assert.equal(row.paidByName, 'Anna Ticket');
    assert.equal(row.refundRecipientName, null);

    // Ben keeps the refund for himself when he hands the ticket to Cem, and Cem can not give it away.
    await api('POST', '/ticket-transfers/redeem', c, { code: (await give(b, 'giver')).body.transfer.code, refundTo: 'giver' });
    assert.equal((await registration(eventId, c)).refund_user_id, b.id);
    assert.equal((await api('GET', '/registrations', c)).body[0].refundRecipientName, 'Ben Ticket');
    const back = (await give(c, 'receiver')).body.transfer.code;
    assert.deepEqual((await api('POST', '/ticket-transfers/preview', a, { code: back })).body.refund, { to: 'other', name: 'Ben Ticket', stripe: 'transfer' });

    const manual = await api('POST', `/events/${eventId}/registrations/${c.id}/refund`, staff, { manual: true });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    const { rows } = await query('SELECT stripe_refund_id, refunded_at, paid_by_user_id FROM payments WHERE event_id = $1', [eventId]);
    assert.equal(rows[0].stripe_refund_id, null);
    assert.ok(rows[0].refunded_at);
    assert.equal(rows[0].paid_by_user_id, a.id);
  });
});

test('the mails say who gets a refund and what Stripe can not do', async () => {
  const { renderSlotEmail } = await import('../../backend/emailTemplates/send.js');
  for (const slot of ['ticket_given', 'ticket_received']) {
    const extra = { eventName: 'Con', receiverName: 'Ben', giverName: 'Anna', paid: true, refundName: 'Ben', link: 'https://x.example' };
    const { body } = await renderSlotEmail(slot, { extra: { ...extra, stripeOriginal: false, stripeTransfer: true } });
    assert.match(body, /geht das Geld an Ben\. Bezahlt wurde über Stripe\. Stripe kann nur auf das Zahlungsmittel erstatten/);
    assert.match(body, /überweist Ben das Geld deshalb selbst/);
    const other = (await renderSlotEmail(slot, { extra: { ...extra, stripeOriginal: false, stripeTransfer: false } })).body;
    assert.doesNotMatch(other, /Stripe/);
  }
});
