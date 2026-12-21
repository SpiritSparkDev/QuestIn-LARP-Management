import { test } from 'node:test';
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
const { resetRateLimits } = await import('../../backend/middleware/rateLimit.js');
const { createSession } = await import('../../backend/auth/sessions.js');

test.beforeEach(async () => {
  resetRateLimits();
  await query('DELETE FROM smtp_settings');
});

// A Direktanmeldung: guest user + registration carrying the ticket link token.
async function makeGuestWithTicket({ withEmail = true, isGuest = true } = {}) {
  const email = withEmail ? `guest-acc-${crypto.randomUUID()}@example.com` : null;
  const { rows } = await query(
    `INSERT INTO users (email, first_name, last_name, group_id, is_guest, email_verified)
     VALUES ($1, 'Gast', 'Person', (SELECT id FROM groups WHERE key = 'mitglied'), $2, false) RETURNING id`,
    [email, isGuest]
  );
  const userId = rows[0].id;
  const { rows: eventRows } = await query(
    "INSERT INTO events (name, event_date, is_active) VALUES ('Konto-Wunsch Con', '2027-09-01', true) RETURNING id"
  );
  const token = crypto.randomBytes(16).toString('hex');
  await query(
    `INSERT INTO registrations (user_id, event_id, con_role, status, payment_token, payment_token_expires_at)
     VALUES ($1, $2, 'sc', 'confirmed', $3, now() + interval '30 days')`,
    [userId, eventRows[0].id, token]
  );
  return { userId, email, token };
}

const post = (port, token, body) => fetch(`http://localhost:${port}/public/registrations/${token}/account-request`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('GET account-request tells the ticket page whether to offer "Konto anlegen"', async () => {
  await withTestServer(async (port) => {
    const guest = await makeGuestWithTicket();
    const res = await fetch(`http://localhost:${port}/public/registrations/${guest.token}/account-request`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { isGuest: true, hasEmail: true, openRequest: null });

    const member = await makeGuestWithTicket({ isGuest: false });
    const res2 = await fetch(`http://localhost:${port}/public/registrations/${member.token}/account-request`);
    assert.deepEqual(await res2.json(), { isGuest: false });

    const res3 = await fetch(`http://localhost:${port}/public/registrations/nope/account-request`);
    assert.equal(res3.status, 404);
  });
});

test('POST account-request without privacy consent is refused', async () => {
  await withTestServer(async (port) => {
    const guest = await makeGuestWithTicket();
    const res = await post(port, guest.token, { method: 'email' });
    assert.equal(res.status, 400);
    const res2 = await post(port, guest.token, { method: 'contact', contact: '0170 123', privacyAccepted: false });
    assert.equal(res2.status, 400);
    const { rows } = await query('SELECT 1 FROM guest_account_requests WHERE user_id = $1', [guest.userId]);
    assert.equal(rows.length, 0);
  });
});

test('POST account-request method email mails the conversion link and records the consent', async () => {
  await withTestServer(async (port) => {
    const guest = await makeGuestWithTicket();
    const res = await post(port, guest.token, { method: 'email', privacyAccepted: true });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { method: 'email', emailSent: true });

    const { rows: inv } = await query('SELECT token FROM invitations WHERE user_id = $1', [guest.userId]);
    assert.equal(inv.length, 1);
    const { rows: log } = await query('SELECT slot FROM email_log WHERE to_address = $1', [guest.email]);
    assert.deepEqual(log.map((r) => r.slot), ['invitation']);
    const { rows: req } = await query('SELECT method, privacy_accepted_at, handled_at FROM guest_account_requests WHERE user_id = $1', [guest.userId]);
    assert.equal(req[0].method, 'email');
    assert.ok(req[0].privacy_accepted_at);
    assert.ok(req[0].handled_at, 'mailed link = handled');

    // The link turns the guest into a full account.
    const redeem = await fetch(`http://localhost:${port}/auth/invite/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: inv[0].token, password: 'correct horse battery staple' }),
    });
    assert.equal(redeem.status, 200);
    const after = await fetch(`http://localhost:${port}/public/registrations/${guest.token}/account-request`);
    assert.deepEqual(await after.json(), { isGuest: false });
  });
});

test('POST account-request method email needs an address on file', async () => {
  await withTestServer(async (port) => {
    const guest = await makeGuestWithTicket({ withEmail: false });
    const res = await post(port, guest.token, { method: 'email', privacyAccepted: true });
    assert.equal(res.status, 400);
  });
});

test('POST account-request method contact stays open in the member list until a conversion link is created', async () => {
  await withTestServer(async (port) => {
    const guest = await makeGuestWithTicket({ withEmail: false });
    assert.equal((await post(port, guest.token, { method: 'contact', contact: '  ', privacyAccepted: true })).status, 400);
    const res = await post(port, guest.token, { method: 'contact', contact: 'Discord: gast#1', privacyAccepted: true });
    assert.equal(res.status, 201);

    const state = await (await fetch(`http://localhost:${port}/public/registrations/${guest.token}/account-request`)).json();
    assert.equal(state.openRequest.method, 'contact');

    const { rows } = await query(
      `INSERT INTO users (email, first_name, last_name, group_id, email_verified)
       VALUES ($1, 'Admin', 'Acc', (SELECT id FROM groups WHERE key = 'admin'), true) RETURNING id`,
      [`admin-acc-${crypto.randomUUID()}@example.com`]
    );
    const { token: sessionToken } = await createSession(rows[0].id);
    const cookie = `session=${sessionToken}`;
    const list = await (await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } })).json();
    const entry = (Array.isArray(list) ? list : list.members).find((m) => m.id === guest.userId);
    assert.equal(entry.accountRequest.method, 'contact');
    assert.equal(entry.accountRequest.contact, 'Discord: gast#1');

    const conv = await fetch(`http://localhost:${port}/members/${guest.userId}/generate-conversion-link`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(conv.status, 201);
    const list2 = await (await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } })).json();
    const entry2 = (Array.isArray(list2) ? list2 : list2.members).find((m) => m.id === guest.userId);
    assert.equal(entry2.accountRequest, null);
  });
});

test.after(async () => {
  await closePool();
});
