import { test, after } from 'node:test';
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
const { encryptFieldBlob } = await import('../../backend/accountFields.js');
const { encryptFieldBlob: encryptRegistrationBlob } = await import('../../backend/registrationFields.js');
const { createSession } = await import('../../backend/auth/sessions.js');

const { rows: [{ schema: originalScSchema }] } = await query('SELECT schema FROM sc_character_schema LIMIT 1');

after(async () => {
  await query('UPDATE sc_character_schema SET schema = $1', [JSON.stringify(originalScSchema ?? [])]);
  await query("UPDATE users SET group_id = (SELECT id FROM groups WHERE key = 'mitglied') WHERE group_id IN (SELECT id FROM groups WHERE key LIKE 'cols\\_test\\_%')");
  await query("DELETE FROM groups WHERE key LIKE 'cols\\_test\\_%'");
  await closePool();
});

async function makeGroup({ accountFields, canExportSensitive = false, canOverride = false }) {
  const key = `cols_test_${crypto.randomUUID().slice(0, 8)}`;
  await query(
    `INSERT INTO groups (key, name, visible_menus, account_fields, can_edit_characters, can_override_checkin_status, can_export_members, can_export_sensitive)
     VALUES ($1, $1, '["mitglieder"]', $2, false, $3, false, $4)`,
    [key, JSON.stringify(accountFields), canOverride, canExportSensitive]
  );
  return key;
}

async function makeUser(groupKey, accountData = {}) {
  const { rows } = await query(
    `INSERT INTO users (email, first_name, last_name, group_id, email_verified, account_data_enc)
     VALUES ($1, 'Spalten', 'Test', (SELECT id FROM groups WHERE key = $2), true, $3) RETURNING id`,
    [`cols-${crypto.randomUUID()}@example.com`, groupKey, encryptFieldBlob(accountData)]
  );
  const session = await createSession(rows[0].id);
  return { userId: rows[0].id, cookie: `session=${session.token}` };
}

const getColumns = async (port, cookie) => {
  const res = await fetch(`http://localhost:${port}/members/columns`, { headers: { Cookie: cookie } });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
};

test('GET /members/columns needs the Mitglieder menu', async () => {
  await withTestServer(async (port) => {
    const { rows: [g] } = await query("SELECT key FROM groups WHERE NOT visible_menus ? 'mitglieder' LIMIT 1");
    const outsider = await makeUser(g.key);
    assert.equal((await getColumns(port, outsider.cookie)).status, 403);
  });
});

test('OT and registration fields follow the group fields; health data also needs the sensitive permission', async () => {
  await withTestServer(async (port) => {
    const member = await makeUser('mitglied', { phone: '0123', medicalNotes: 'Allergie', birthdate: '1990-01-01' });
    const { rows: [event] } = await query("INSERT INTO events (name, event_date, is_active) VALUES ('Spalten-Con', '2027-05-01', true) RETURNING id");
    await query(
      "INSERT INTO registrations (user_id, event_id, status, amount_due_cents, con_payer, registration_data_enc) VALUES ($1, $2, 'pending', 4500, true, $3)",
      [member.userId, event.id, encryptRegistrationBlob({ travelMethod: 'Bahn', photoOptOut: true })]
    );

    const limited = await makeUser(await makeGroup({ accountFields: ['phone', 'medicalNotes'] }));
    const { body } = await getColumns(port, limited.cookie);
    const ids = body.columns.map((c) => c.id);
    assert.ok(ids.includes('ot:phone'));
    assert.ok(!ids.includes('ot:medicalNotes'), 'health data needs can_export_sensitive');
    assert.ok(!ids.includes('ot:birthdate'));
    assert.ok(!ids.includes('reg:travelMethod'));
    assert.ok(ids.includes('reg:_amountDue'));
    const v = body.values[member.userId];
    assert.deepEqual(v.ot, { phone: '0123' });
    assert.equal(v.regs[event.id]._amountDue, 45);
    assert.equal(v.regs[event.id]._conPayer, true);
    assert.equal(v.regs[event.id].travelMethod, undefined);

    const full = await makeUser(await makeGroup({ accountFields: ['phone', 'medicalNotes', 'travelMethod'], canExportSensitive: true }));
    const { body: fullBody } = await getColumns(port, full.cookie);
    assert.ok(fullBody.columns.some((c) => c.id === 'ot:medicalNotes'));
    assert.deepEqual(fullBody.values[member.userId].ot, { phone: '0123', medicalNotes: 'Allergie' });
    assert.equal(fullBody.values[member.userId].regs[event.id].travelMethod, 'Bahn');
    assert.equal(fullBody.values[member.userId].regs[event.id].photoOptOut, undefined);
  });
});

test('character fields: only public ones, unless the viewer may override check-in', async () => {
  await withTestServer(async (port) => {
    await query('UPDATE sc_character_schema SET schema = $1', [JSON.stringify([
      { key: 'volk', label: 'Volk', type: 'text', public: true },
      { key: 'geheimnis', label: 'Geheimnis', type: 'text' },
    ])]);
    const player = await makeUser('mitglied');
    const { rows: [event] } = await query("INSERT INTO events (name, event_date, is_active) VALUES ('IT-Con', '2027-06-01', true) RETURNING id");
    const { rows: [character] } = await query(
      "INSERT INTO characters (user_id, name, data) VALUES ($1, 'Alrik', $2) RETURNING id",
      [player.userId, JSON.stringify({ volk: 'Zwerg', geheimnis: 'Spion' })]
    );
    await query("INSERT INTO registrations (user_id, event_id, status, character_id) VALUES ($1, $2, 'pending', $3)", [player.userId, event.id, character.id]);

    const plain = await makeUser(await makeGroup({ accountFields: [] }));
    const { body } = await getColumns(port, plain.cookie);
    assert.ok(body.columns.some((c) => c.id === 'it:volk'));
    assert.ok(!body.columns.some((c) => c.id === 'it:geheimnis'));
    assert.deepEqual(body.values[player.userId].characters[character.id], { _name: 'Alrik', volk: 'Zwerg' });
    assert.equal(body.values[player.userId].regs[event.id].characterId, character.id);

    const staff = await makeUser(await makeGroup({ accountFields: [], canOverride: true }));
    const { body: staffBody } = await getColumns(port, staff.cookie);
    assert.deepEqual(staffBody.values[player.userId].characters[character.id], { _name: 'Alrik', volk: 'Zwerg', geheimnis: 'Spion' });
  });
});

test('GET /members, GET and PATCH /members/:id only return the OT fields the viewer group may see', async () => {
  await withTestServer(async (port) => {
    const member = await makeUser('mitglied', { phone: '0456', medicalNotes: 'Asthma', address: 'Weg 1' });
    const viewer = await makeUser(await makeGroup({ accountFields: ['phone'] }));
    const get = async (path, init = {}) => (await fetch(`http://localhost:${port}${path}`, { ...init, headers: { Cookie: viewer.cookie, 'Content-Type': 'application/json' } })).json();

    const listed = (await get('/members')).find((m) => m.id === member.userId);
    assert.equal(listed.phone, '0456');
    assert.equal(listed.medicalNotes, undefined);
    assert.equal(listed.address, undefined);
    assert.equal(listed.lastName, 'Test', 'structural fields stay');

    const single = await get(`/members/${member.userId}`);
    assert.equal(single.phone, '0456');
    assert.equal(single.medicalNotes, undefined);

    const patched = await get(`/members/${member.userId}`, { method: 'PATCH', body: JSON.stringify({ phone: '0789' }) });
    assert.equal(patched.phone, '0789');
    assert.equal(patched.medicalNotes, undefined);
    assert.equal(patched.address, undefined);
  });
});
