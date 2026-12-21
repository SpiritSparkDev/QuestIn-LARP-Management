import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
  || 'postgres://app:app@localhost:5433/pakyrion_test';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
delete process.env.SMTP_HOST;

const { runMigrations } = await import('../../db/migrate.js');
await runMigrations();
const { seedGroups } = await import('../../db/seedGroups.js');
await seedGroups();
const { query, closePool } = await import('../../backend/db.js');
const { markPaidManually } = await import('../../backend/payments/repository.js');

async function makeUser({ email, managedBy = null, isGuest = false, first = 'Zahl' }) {
  const { rows } = await query(
    `INSERT INTO users (email, first_name, last_name, group_id, managed_by_user_id, is_guest, email_verified)
     VALUES ($1, $2, 'Test', (SELECT id FROM groups WHERE key = 'mitglied'), $3, $4, true) RETURNING id`,
    [email, first, managedBy, isGuest]
  );
  return rows[0].id;
}

async function paidRegistration(userId) {
  const { rows } = await query("INSERT INTO events (name, event_date, is_active) VALUES ('Zahlmail Con', '2027-05-01', true) RETURNING id");
  await query("INSERT INTO registrations (user_id, event_id, con_role, status, amount_due_cents) VALUES ($1, $2, 'sc', 'confirmed', 5000)", [userId, rows[0].id]);
  return rows[0].id;
}

// The mail is fire-and-forget after the booking: wait for its log entry.
async function waitForLog(userId) {
  for (let i = 0; i < 50; i++) {
    const { rows } = await query("SELECT to_address, subject FROM email_log WHERE user_id = $1 AND slot = 'payment_received'", [userId]);
    if (rows.length) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
}

test('payment-received mail goes to the person', async () => {
  const email = `paymail-${crypto.randomUUID()}@example.com`;
  const userId = await makeUser({ email });
  const admin = await makeUser({ email: `paymail-admin-${crypto.randomUUID()}@example.com` });
  await markPaidManually(await paidRegistration(userId), userId, admin);
  const log = await waitForLog(userId);
  assert.equal(log.length, 1);
  assert.equal(log[0].to_address, email);
});

test('payment-received mail for a managed person without address goes to the manager and names the person', async () => {
  const managerEmail = `paymail-mgr-${crypto.randomUUID()}@example.com`;
  const manager = await makeUser({ email: managerEmail });
  const child = await makeUser({ email: null, managedBy: manager, isGuest: true, first: 'Kind' });
  await markPaidManually(await paidRegistration(child), child, manager);
  const log = await waitForLog(child);
  assert.equal(log.length, 1);
  assert.equal(log[0].to_address, managerEmail);
  assert.match(log[0].subject, /Kind/);
});

test.after(async () => {
  await closePool();
});
