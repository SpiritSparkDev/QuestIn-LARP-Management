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
const { createSession } = await import('../../backend/auth/sessions.js');
const { createServer } = await import('../../backend/server.js');

async function makeUserAndSession(groupKey = 'mitglied') {
  const { rows } = await query(
    "INSERT INTO users (email, first_name, last_name, group_id, email_verified) VALUES ($1, 'Members', 'Test', (SELECT id FROM groups WHERE key = $2), true) RETURNING id",
    [`members-${groupKey}-${crypto.randomUUID()}@example.com`, groupKey]
  );
  const session = await createSession(rows[0].id);
  return { userId: rows[0].id, cookie: `session=${session.token}` };
}

test('GET /members rejects a group without the mitglieder menu', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('mitglied');
    const res = await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 403);
  } finally {
    server.close();
  }
});

test('GET /members includes both active members and open invitations', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const invitedEmail = `invite-list-${crypto.randomUUID()}@example.com`;
    const inviteRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email: invitedEmail, firstName: 'Invited', lastName: 'Member', group: 'mitglied' }),
    });
    assert.equal(inviteRes.status, 201);

    const res = await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    const members = await res.json();
    assert.ok(members.some((m) => m.status === 'active'));
    assert.ok(members.some((m) => m.status === 'invited' && m.email === invitedEmail));
  } finally {
    server.close();
  }
});

test('GET /members lists managed persons and names the person who manages them', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const owner = await makeUserAndSession('mitglied');
    const { rows } = await query(
      "INSERT INTO users (email, first_name, last_name, group_id, is_guest, email_verified, managed_by_user_id) VALUES (NULL, 'Verwaltet', 'Kind', (SELECT id FROM groups WHERE key = 'mitglied'), true, false, $1) RETURNING id",
      [owner.userId]
    );

    const members = await (await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } })).json();
    const managed = members.find((m) => m.id === rows[0].id);
    assert.ok(managed, 'managed person is part of the list');
    assert.equal(managed.managedBy.id, owner.userId);
    assert.equal(managed.managedBy.name, 'Members Test');
    assert.equal(members.find((m) => m.id === owner.userId).managedBy, null);

    const detail = await (await fetch(`http://localhost:${port}/members/${rows[0].id}`, { headers: { Cookie: cookie } })).json();
    assert.equal(detail.managedBy.id, owner.userId);
  } finally {
    server.close();
  }
});

test('GET /members includes each member\'s event registrations (event and status)', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const member = await makeUserAndSession('mitglied');
    const { rows: ev } = await query("INSERT INTO events (name, event_date) VALUES ('Filter-Con', '2027-05-05') RETURNING id");
    await query("INSERT INTO registrations (user_id, event_id, con_role, status) VALUES ($1, $2, 'helfer', 'confirmed')", [member.userId, ev[0].id]);

    const members = await (await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } })).json();
    const entry = members.find((m) => m.id === member.userId);
    assert.deepEqual(entry.registrations, [{ eventId: ev[0].id, status: 'confirmed', conPayer: false, conRole: 'helfer', flags: [], paidAt: null, transferNotifiedAt: null }]);
    const other = members.find((m) => m.id !== member.userId && m.status === 'active');
    assert.ok(Array.isArray(other.registrations));
  } finally {
    server.close();
  }
});

test('GET /members names each member\'s play group (managed persons count for their manager\'s group)', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const manager = await makeUserAndSession('mitglied');
    await query("UPDATE users SET group_name = 'Rabenschar' WHERE id = $1", [manager.userId]);
    const joined = await makeUserAndSession('mitglied');
    await query('UPDATE users SET group_parent_id = $2 WHERE id = $1', [joined.userId, manager.userId]);
    const { rows: managedRows } = await query(
      "INSERT INTO users (email, first_name, last_name, group_id, is_guest, email_verified, managed_by_user_id) VALUES (NULL, 'Gruppen', 'Kind', (SELECT id FROM groups WHERE key = 'mitglied'), true, false, $1) RETURNING id",
      [joined.userId]
    );
    const loner = await makeUserAndSession('mitglied');

    const members = await (await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } })).json();
    const playGroupOf = (id) => members.find((m) => m.id === id).playGroup;
    const expected = { id: manager.userId, name: 'Rabenschar (Members Test)' };
    assert.deepEqual(playGroupOf(manager.userId), expected);
    assert.deepEqual(playGroupOf(joined.userId), expected);
    assert.deepEqual(playGroupOf(managedRows[0].id), expected);
    assert.equal(playGroupOf(loner.userId), null);
  } finally {
    server.close();
  }
});

test('GET /members/:id returns every field regardless of the viewer\'s own permissions, plus the member\'s characters', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    await fetch(`http://localhost:${port}/members/${targetId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ medicalNotes: 'Testnotizen' }),
    });

    const { rows: eventRows } = await query(
      "INSERT INTO events (name, event_date) VALUES ('Detail Test Event', '2026-01-01') RETURNING id"
    );
    const { rows: charRows } = await query(
      "INSERT INTO characters (user_id, name, data) VALUES ($1, 'Detail Test Char', '{}') RETURNING id",
      [targetId]
    );
    await query(
      "INSERT INTO registrations (user_id, event_id, con_role, character_id) VALUES ($1, $2, 'sc', $3)",
      [targetId, eventRows[0].id, charRows[0].id]
    );

    // moderator has the 'mitglieder' menu (so it passes requireMenu and can
    // reach GET /members/:id) but, per defaults, lacks 'group' in its
    // account_fields — proving the response isn't filtered down to what
    // the VIEWER may edit, only what PATCH would let them change.
    const { cookie: orgaCookie } = await makeUserAndSession('moderator');
    const res = await fetch(`http://localhost:${port}/members/${targetId}`, { headers: { Cookie: orgaCookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.medicalNotes, 'Testnotizen');
    assert.equal(body.group.key, 'mitglied');
    assert.equal(body.group.name, 'Mitglied');
    assert.ok(body.characters.some((c) => c.name === 'Detail Test Char' && c.eventName === 'Detail Test Event'));

    await query('DELETE FROM events WHERE id = $1', [eventRows[0].id]);
  } finally {
    server.close();
  }
});

test('PATCH /members/:id rejects a field the caller group is not permitted to edit', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    // moderator has 'mitglieder' access (so it passes requireMenu) but, per
    // defaults, does NOT have 'group' in its account_fields — a real,
    // meaningful case to test, not an arbitrary one: moderator must not be
    // able to reassign a member's group despite being able to reach this
    // endpoint at all.
    const { cookie } = await makeUserAndSession('moderator');
    const { userId: targetId } = await makeUserAndSession('mitglied');
    const res = await fetch(`http://localhost:${port}/members/${targetId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ group: 'admin' }),
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('PATCH /members/:id updates an allowed field for an admin caller', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');
    const res = await fetch(`http://localhost:${port}/members/${targetId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ address: 'Neue Adresse 1' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.address, 'Neue Adresse 1');
  } finally {
    server.close();
  }
});

test('POST /members/invite allows multiple pending invitations to the same unregistered email', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `invite-${crypto.randomUUID()}@example.com`;
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'New', lastName: 'Member', group: 'mitglied' }),
    });
    assert.equal(res.status, 201);

    const dupeRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Again', lastName: 'Member', group: 'mitglied' }),
    });
    // First invite doesn't create a users row, so this checks the SECOND
    // invite to the same still-pending address is allowed (no uniqueness
    // constraint on invitations.email) — only an existing users row 409s.
    assert.equal(dupeRes.status, 201);
  } finally {
    server.close();
  }
});

test('POST /members/invite rejects an email that already belongs to a registered user', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `members-invite-existing-${crypto.randomUUID()}@example.com`;
    await query(
      "INSERT INTO users (email, first_name, last_name, group_id, email_verified) VALUES ($1, 'Existing', 'Member', (SELECT id FROM groups WHERE key = $2), true)",
      [email, 'mitglied']
    );

    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Duplicate', lastName: 'Member', group: 'mitglied' }),
    });
    assert.equal(res.status, 409);
  } finally {
    server.close();
  }
});

test('POST /members/invite defaults to the mitglied group when group is omitted', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `invite-default-${crypto.randomUUID()}@example.com`;
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Default', lastName: 'Group' }),
    });
    assert.equal(res.status, 201);
    const { rows } = await query('SELECT group_id FROM invitations WHERE email = $1', [email]);
    const { rows: scGroup } = await query("SELECT id FROM groups WHERE key = 'mitglied'");
    assert.equal(rows[0].group_id, scGroup[0].id);
  } finally {
    server.close();
  }
});

test('POST /members/invite rejects an explicit group from a caller without the group permission', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    // moderator has 'mitglieder' menu access (so it passes requireMenu) but,
    // per defaults, does NOT have 'group' in its account_fields — this is
    // exactly the case the fix guards: a group that can invite people but
    // must not be able to hand out a higher group than its own reach.
    const { cookie } = await makeUserAndSession('moderator');
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email: `invite-blocked-${crypto.randomUUID()}@example.com`, firstName: 'Blocked', lastName: 'Member', group: 'admin' }),
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /members/invite reports emailSent: false when SMTP is unreachable, but still creates the invitation', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `invite-mail-fail-${crypto.randomUUID()}@example.com`;

    // This test's premise (mailer.js falls through to SMTP_HOST/SMTP_PORT
    // below) only holds if no smtp_settings row exists — clear any row a
    // prior test in this run may have left behind, so this test doesn't
    // depend on run order.
    await query('DELETE FROM smtp_settings');

    // Point SMTP at an unreachable host for the duration of this one request —
    // mailer.js's DB-first lookup finds no smtp_settings row in the test DB,
    // so it falls through to these environment variables.
    const originalHost = process.env.SMTP_HOST;
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1'; // nothing listens on port 1; connection refused fast
    try {
      const res = await fetch(`http://localhost:${port}/members/invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ email, firstName: 'Mail', lastName: 'Fail', group: 'mitglied' }),
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.emailSent, false);
    } finally {
      if (originalHost === undefined) delete process.env.SMTP_HOST; else process.env.SMTP_HOST = originalHost;
      delete process.env.SMTP_PORT;
    }
  } finally {
    server.close();
  }
});

test('POST /members/invitations/:id/resend issues a new token', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `resend-route-${crypto.randomUUID()}@example.com`;
    const createRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Resend', lastName: 'Route', group: 'mitglied' }),
    });
    const created = await createRes.json();
    const resendRes = await fetch(`http://localhost:${port}/members/invitations/${created.id}/resend`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(resendRes.status, 200);
  } finally {
    server.close();
  }
});

test('POST /members/invitations/:id/resend reports emailSent: false when SMTP is unreachable, but still reissues the token', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');

    await query('DELETE FROM smtp_settings');

    const email = `resend-mail-fail-${crypto.randomUUID()}@example.com`;
    const createRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Resend', lastName: 'Fail', group: 'mitglied' }),
    });
    const created = await createRes.json();

    const originalHost = process.env.SMTP_HOST;
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1'; // nothing listens on port 1; connection refused fast
    try {
      const resendRes = await fetch(`http://localhost:${port}/members/invitations/${created.id}/resend`, {
        method: 'POST',
        headers: { Cookie: cookie },
      });
      assert.equal(resendRes.status, 200);
      const body = await resendRes.json();
      assert.equal(body.emailSent, false);
    } finally {
      if (originalHost === undefined) delete process.env.SMTP_HOST; else process.env.SMTP_HOST = originalHost;
      delete process.env.SMTP_PORT;
    }
  } finally {
    server.close();
  }
});

test('POST /members/invite ignores an attacker-supplied groupId that bypasses the group field check', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    // moderator lacks 'group' in its account_fields, so filterToAllowedFields
    // blocks the 'group' key — but createInvitation is built from
    // { ...rest, groupId, invitedBy }, and 'groupId' (a different key
    // name) isn't one of the allowed account field keys at all, so before the fix a caller
    // could sneak a real, valid group uuid through under the wrong key
    // and have it silently override the server-computed groupId via
    // object-spread order. Using the real admin group id (not a bogus
    // one) proves this is a valid-but-unauthorized override being
    // ignored, not just invalid-input rejection.
    const { cookie } = await makeUserAndSession('moderator');
    const { rows: adminGroup } = await query("SELECT id FROM groups WHERE key = 'admin'");
    const email = `invite-groupid-bypass-${crypto.randomUUID()}@example.com`;
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'GroupId', lastName: 'Bypass', groupId: adminGroup[0].id }),
    });
    assert.equal(res.status, 201);
    const { rows } = await query('SELECT group_id FROM invitations WHERE email = $1', [email]);
    const { rows: scGroup } = await query("SELECT id FROM groups WHERE key = 'mitglied'");
    assert.equal(rows[0].group_id, scGroup[0].id);
    assert.notEqual(rows[0].group_id, adminGroup[0].id);
  } finally {
    server.close();
  }
});

test('POST /members/invite accepts an optional eventId and rejects an unknown one', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const { rows: eventRows } = await query(
      "INSERT INTO events (name, event_date) VALUES ('Members Invite Test Con', '2027-06-01') RETURNING id"
    );
    const email = `invite-event-${crypto.randomUUID()}@example.com`;

    const badRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Event', lastName: 'Invite', group: 'mitglied', eventId: crypto.randomUUID() }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Event', lastName: 'Invite', group: 'mitglied', eventId: eventRows[0].id }),
    });
    assert.equal(okRes.status, 201);
    const { rows } = await query('SELECT event_id FROM invitations WHERE email = $1', [email]);
    assert.equal(rows[0].event_id, eventRows[0].id);
  } finally {
    server.close();
  }
});

test('POST /members/invitations/:id/cancel cancels an open invitation and it disappears from GET /members', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `invite-cancel-route-${crypto.randomUUID()}@example.com`;
    const createRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Cancel', lastName: 'Route', group: 'mitglied' }),
    });
    const created = await createRes.json();

    const cancelRes = await fetch(`http://localhost:${port}/members/invitations/${created.id}/cancel`, {
      method: 'POST', headers: { Cookie: cookie },
    });
    assert.equal(cancelRes.status, 200);

    const listRes = await fetch(`http://localhost:${port}/members`, { headers: { Cookie: cookie } });
    const list = await listRes.json();
    assert.equal(list.some((m) => m.email === email), false);

    const secondCancelRes = await fetch(`http://localhost:${port}/members/invitations/${created.id}/cancel`, {
      method: 'POST', headers: { Cookie: cookie },
    });
    assert.equal(secondCancelRes.status, 409);
  } finally {
    server.close();
  }
});

test('POST /members/invite with sendEmail: false skips the mail send and returns a link with the token', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `invite-no-email-${crypto.randomUUID()}@example.com`;
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'No', lastName: 'Email', group: 'mitglied', sendEmail: false }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.emailSent, null);
    const { rows } = await query('SELECT token FROM invitations WHERE email = $1', [email]);
    assert.ok(body.link.includes(rows[0].token));
    assert.ok(body.link.includes('/set-password.html?token='));
  } finally {
    server.close();
  }
});

test('POST /members/invite defaults sendEmail to true and still attempts to send', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `invite-default-send-${crypto.randomUUID()}@example.com`;
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Default', lastName: 'Send', group: 'mitglied' }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    // No SMTP configured, so mailer.js falls back to nodemailer's
    // jsonTransport, which always "succeeds" -- emailSent is true (attempted
    // and succeeded), not null (which would mean "never attempted").
    assert.equal(body.emailSent, true);
  } finally {
    server.close();
  }
});

test('POST /members/invitations/:id/resend with sendEmail: false skips the mail send and returns a link', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');
    const email = `resend-no-email-${crypto.randomUUID()}@example.com`;
    const createRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Resend', lastName: 'NoEmail', group: 'mitglied' }),
    });
    const created = await createRes.json();

    const resendRes = await fetch(`http://localhost:${port}/members/invitations/${created.id}/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ sendEmail: false }),
    });
    assert.equal(resendRes.status, 200);
    const body = await resendRes.json();
    assert.equal(body.emailSent, null);
    assert.ok(body.link.includes('/set-password.html?token='));
  } finally {
    server.close();
  }
});

test('POST /members/invite uses the configured invitationTtlDays for expires_at, not a hardcoded value', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('admin');

    // Use a value that differs from both the column default (3, from the
    // migration) and createInvitation's own fallback default (also 3) --
    // otherwise this test would pass even if the app-settings wiring were
    // never hooked up at all.
    const putRes = await fetch(`http://localhost:${port}/app-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ invitationTtlDays: 10 }),
    });
    assert.equal(putRes.status, 200);

    const email = `invite-ttl-${crypto.randomUUID()}@example.com`;
    const res = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ email, firstName: 'Ttl', lastName: 'Check', group: 'mitglied' }),
    });
    assert.equal(res.status, 201);

    const { rows } = await query('SELECT expires_at, created_at FROM invitations WHERE email = $1', [email]);
    const ttlMs = new Date(rows[0].expires_at).getTime() - new Date(rows[0].created_at).getTime();
    const tenDaysMs = 10 * 24 * 60 * 60 * 1000;
    // Allow a small margin for test execution time; a hardcoded or
    // default-only TTL would miss this window entirely.
    assert.ok(Math.abs(ttlMs - tenDaysMs) < 60_000, `expected ~10 days, got ${ttlMs}ms`);
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate blocks login, kills sessions, and hides the member from the default list', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId, cookie: targetCookie } = await makeUserAndSession('mitglied');

    const listBefore = await fetch(`http://localhost:${port}/members`, { headers: { Cookie: adminCookie } });
    const membersBefore = await listBefore.json();
    assert.ok(membersBefore.some((m) => m.id === targetId));

    const deactivateRes = await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(deactivateRes.status, 200);

    // The target's pre-existing session must be dead immediately.
    const meRes = await fetch(`http://localhost:${port}/account`, { headers: { Cookie: targetCookie } });
    assert.equal(meRes.status, 401);

    // Deactivated members are hidden from the default list...
    const listAfter = await fetch(`http://localhost:${port}/members`, { headers: { Cookie: adminCookie } });
    const membersAfter = await listAfter.json();
    assert.ok(!membersAfter.some((m) => m.id === targetId));

    // ...but visible with includeDeactivated=true, with status 'deactivated'.
    const listIncluding = await fetch(`http://localhost:${port}/members?includeDeactivated=true`, { headers: { Cookie: adminCookie } });
    const membersIncluding = await listIncluding.json();
    const found = membersIncluding.find((m) => m.id === targetId);
    assert.ok(found);
    assert.equal(found.status, 'deactivated');
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate cancels open registrations of upcoming events only', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { userId: adminId, cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');
    const event = async (date, ended = false) => (await query(
      `INSERT INTO events (name, event_date, ended_at) VALUES ('Deactivate-Con', $1, ${ended ? 'now()' : 'NULL'}) RETURNING id`, [date]
    )).rows[0].id;
    const upcomingPending = await event('2099-01-01');
    const upcomingWaitlisted = await event('2099-02-01');
    const upcomingCheckedIn = await event('2099-03-01');
    const past = await event('2000-01-01');
    const ended = await event('2099-04-01', true);
    const reg = (eventId, status) => query(
      "INSERT INTO registrations (user_id, event_id, con_role, status) VALUES ($1, $2, 'helfer', $3)", [targetId, eventId, status]
    );
    await reg(upcomingPending, 'pending');
    await reg(upcomingWaitlisted, 'waitlisted');
    await reg(upcomingCheckedIn, 'checked_in');
    await reg(past, 'confirmed');
    await reg(ended, 'confirmed');

    const res = await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    assert.equal(res.status, 200);

    const { rows } = await query('SELECT event_id, status FROM registrations WHERE user_id = $1', [targetId]);
    const statusOf = (eventId) => rows.find((r) => r.event_id === eventId).status;
    assert.equal(statusOf(upcomingPending), 'cancelled');
    assert.equal(statusOf(upcomingWaitlisted), 'cancelled');
    assert.equal(statusOf(upcomingCheckedIn), 'checked_in');
    assert.equal(statusOf(past), 'confirmed');
    assert.equal(statusOf(ended), 'confirmed');

    const { rows: audit } = await query(
      "SELECT actor_id FROM audit_log WHERE action = 'registration.cancelled' AND subject_user_id = $1", [targetId]
    );
    assert.equal(audit.length, 2);
    assert.ok(audit.every((a) => a.actor_id === adminId));
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate rejects deactivating your own account', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { userId: adminId, cookie: adminCookie } = await makeUserAndSession('admin');
    const res = await fetch(`http://localhost:${port}/members/${adminId}/deactivate`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate rejects an uppercase-cased version of your own id', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { userId: adminId, cookie: adminCookie } = await makeUserAndSession('admin');
    const res = await fetch(`http://localhost:${port}/members/${adminId.toUpperCase()}/deactivate`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate is idempotent — a second call does not change the original timestamp', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    const firstTimestamp = (await query('SELECT deactivated_at FROM users WHERE id = $1', [targetId])).rows[0].deactivated_at;

    await new Promise((resolve) => setTimeout(resolve, 50)); // ensure now() would differ if it were re-applied
    const secondRes = await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    assert.equal(secondRes.status, 200);
    const secondTimestamp = (await query('SELECT deactivated_at FROM users WHERE id = $1', [targetId])).rows[0].deactivated_at;

    assert.equal(new Date(firstTimestamp).getTime(), new Date(secondTimestamp).getTime());
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate returns 404 for an unknown member', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const res = await fetch(`http://localhost:${port}/members/${crypto.randomUUID()}/deactivate`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});

test('POST /members/:id/reactivate restores login and default-list visibility', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    const reactivateRes = await fetch(`http://localhost:${port}/members/${targetId}/reactivate`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(reactivateRes.status, 200);

    const listAfter = await fetch(`http://localhost:${port}/members`, { headers: { Cookie: adminCookie } });
    const membersAfter = await listAfter.json();
    const found = membersAfter.find((m) => m.id === targetId);
    assert.ok(found);
    assert.equal(found.status, 'active');
  } finally {
    server.close();
  }
});

test('POST /members/:id/deactivate and /reactivate are rejected for a group without the mitglieder menu', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: scCookie } = await makeUserAndSession('mitglied');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    const deactivateRes = await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, {
      method: 'POST',
      headers: { Cookie: scCookie },
    });
    assert.equal(deactivateRes.status, 403);

    const reactivateRes = await fetch(`http://localhost:${port}/members/${targetId}/reactivate`, {
      method: 'POST',
      headers: { Cookie: scCookie },
    });
    assert.equal(reactivateRes.status, 403);
  } finally {
    server.close();
  }
});

test('DELETE /members/:id rejects deleting a still-active member', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');
    const res = await fetch(`http://localhost:${port}/members/${targetId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('DELETE /members/:id rejects deleting your own account', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { userId: adminId, cookie: adminCookie } = await makeUserAndSession('admin');
    await fetch(`http://localhost:${port}/members/${adminId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    const res = await fetch(`http://localhost:${port}/members/${adminId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('DELETE /members/:id removes a deactivated member', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    await fetch(`http://localhost:${port}/members/${targetId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    const res = await fetch(`http://localhost:${port}/members/${targetId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 200);

    const { rows } = await query('SELECT id FROM users WHERE id = $1', [targetId]);
    assert.equal(rows.length, 0);
  } finally {
    server.close();
  }
});

test('DELETE /members/:id returns 409 when the member is still referenced (e.g. as an invitation\'s inviter)', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: inviterId, cookie: inviterCookie } = await makeUserAndSession('admin');

    const inviteRes = await fetch(`http://localhost:${port}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: inviterCookie },
      body: JSON.stringify({ email: `invited-by-${crypto.randomUUID()}@example.com`, firstName: 'Invited', lastName: 'Member', group: 'mitglied' }),
    });
    assert.equal(inviteRes.status, 201);

    await fetch(`http://localhost:${port}/members/${inviterId}/deactivate`, { method: 'POST', headers: { Cookie: adminCookie } });
    const res = await fetch(`http://localhost:${port}/members/${inviterId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 409);
  } finally {
    server.close();
  }
});

test('GET /members/:id/access-link returns the verify link for an unverified member and lazily creates its token', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { rows } = await query(
      "INSERT INTO users (email, first_name, last_name, group_id, email_verified) VALUES ($1, 'Members', 'Unverified', (SELECT id FROM groups WHERE key = 'mitglied'), false) RETURNING id",
      [`members-unverified-${crypto.randomUUID()}@example.com`]
    );
    const targetId = rows[0].id;

    const res = await fetch(`http://localhost:${port}/members/${targetId}/access-link`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.link, /\/verify\.html\?token=/);

    const { rows: userRows } = await query('SELECT access_token FROM users WHERE id = $1', [targetId]);
    assert.ok(userRows[0].access_token);
  } finally {
    server.close();
  }
});

test('GET /members/:id/access-link returns the reset-password link for an already-verified member', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    const res = await fetch(`http://localhost:${port}/members/${targetId}/access-link`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.link, /\/reset-password\.html\?token=/);
  } finally {
    server.close();
  }
});

test('POST /members/:id/access-link/send emails the member their current access link', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    const res = await fetch(`http://localhost:${port}/members/${targetId}/access-link/send`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.sent, true);
  } finally {
    server.close();
  }
});

test('GET /members/:id/access-link rejects a guest account', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { rows } = await query(
      "INSERT INTO users (email, first_name, last_name, group_id, email_verified, is_guest) VALUES ($1, 'Members', 'Guest', (SELECT id FROM groups WHERE key = 'mitglied'), true, true) RETURNING id",
      [`members-guest-${crypto.randomUUID()}@example.com`]
    );
    const targetId = rows[0].id;

    const res = await fetch(`http://localhost:${port}/members/${targetId}/access-link`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

async function makeGuest({ withEmail = true } = {}) {
  const email = withEmail ? `members-guest-${crypto.randomUUID()}@example.com` : null;
  const { rows } = await query(
    "INSERT INTO users (email, first_name, last_name, group_id, is_guest, email_verified) VALUES ($1, 'Guest', 'Person', (SELECT id FROM groups WHERE key = 'mitglied'), true, false) RETURNING id",
    [email]
  );
  return { id: rows[0].id, email };
}

test('POST /members/:id/generate-conversion-link works for a managed person without e-mail; e-mail and password are set on redeeming', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const managed = await makeGuest({ withEmail: false });
    const res = await fetch(`http://localhost:${port}/members/${managed.id}/generate-conversion-link`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 201);
    const token = new URL((await res.json()).link).searchParams.get('token');

    const email = `members-converted-${crypto.randomUUID()}@example.com`;
    const redeemRes = await fetch(`http://localhost:${port}/auth/invite/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password: 'correct horse battery staple', email }),
    });
    assert.equal(redeemRes.status, 200);
    const { rows } = await query('SELECT is_guest, email FROM users WHERE id = $1', [managed.id]);
    assert.equal(rows[0].is_guest, false);
    assert.equal(rows[0].email, email);
  } finally {
    server.close();
  }
});

test('POST /members/:id/generate-conversion-link rejects a non-guest member', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const { userId: targetId } = await makeUserAndSession('mitglied');

    const res = await fetch(`http://localhost:${port}/members/${targetId}/generate-conversion-link`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /members/:id/generate-conversion-link returns a redeemable set-password link for a guest', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const guest = await makeGuest();

    const res = await fetch(`http://localhost:${port}/members/${guest.id}/generate-conversion-link`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    const token = new URL(body.link).searchParams.get('token');
    assert.ok(token);
    // The guest gets the link by mail right away (jsonTransport in tests).
    assert.equal(body.emailSent, true);
    const { rows: logRows } = await query("SELECT slot FROM email_log WHERE to_address = $1", [guest.email]);
    assert.deepEqual(logRows.map((r) => r.slot), ['invitation']);

    const { rows } = await query('SELECT user_id FROM invitations WHERE token = $1', [token]);
    assert.equal(rows[0].user_id, guest.id);

    const redeemRes = await fetch(`http://localhost:${port}/auth/invite/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password: 'correct horse battery staple' }),
    });
    assert.equal(redeemRes.status, 200);
    const { rows: userRows } = await query('SELECT is_guest FROM users WHERE id = $1', [guest.id]);
    assert.equal(userRows[0].is_guest, false);
  } finally {
    server.close();
  }
});

test('POST /members/:id/generate-conversion-link with sendEmail: false only returns the link', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie: adminCookie } = await makeUserAndSession('admin');
    const guest = await makeGuest();
    const res = await fetch(`http://localhost:${port}/members/${guest.id}/generate-conversion-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ sendEmail: false }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.ok(body.link);
    assert.equal(body.emailSent, null);
    const { rows } = await query('SELECT 1 FROM email_log WHERE to_address = $1', [guest.email]);
    assert.equal(rows.length, 0);
  } finally {
    server.close();
  }
});

test('POST /members/:id/generate-conversion-link rejects a group without the mitglieder menu', async () => {
  const server = createServer().listen(0);
  try {
    const { port } = server.address();
    const { cookie } = await makeUserAndSession('mitglied');
    const guest = await makeGuest();

    const res = await fetch(`http://localhost:${port}/members/${guest.id}/generate-conversion-link`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 403);
  } finally {
    server.close();
  }
});

test.after(async () => {
  await query("DELETE FROM invitations");
  await query("DELETE FROM users WHERE email LIKE 'members-%'");
  await query('DELETE FROM app_settings');
  await closePool();
});
