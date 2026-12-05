import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MEMBER_COUNTERS, registrationsMatch, countMembers } from '../../frontend/js/memberCounts.js';

const reg = (status, eventId = 'e1') => ({ status, eventId });

test('registrationsMatch: registered excludes waitlist and cancelled, paid covers confirmed up to checked out', () => {
  assert.equal(registrationsMatch([], ''), true);
  assert.equal(registrationsMatch([], 'registered'), false);
  assert.equal(registrationsMatch([], 'none'), true);
  assert.equal(registrationsMatch([reg('pending')], 'none'), false);
  for (const st of ['pending', 'confirmed', 'checked_in', 'checked_out']) assert.equal(registrationsMatch([reg(st)], 'registered'), true, st);
  for (const st of ['waitlisted', 'cancelled']) assert.equal(registrationsMatch([reg(st)], 'registered'), false, st);
  for (const st of ['confirmed', 'checked_in', 'checked_out']) assert.equal(registrationsMatch([reg(st)], 'paid'), true, st);
  for (const st of ['pending', 'waitlisted', 'cancelled']) assert.equal(registrationsMatch([reg(st)], 'paid'), false, st);
  // A plain status matches only itself.
  assert.equal(registrationsMatch([reg('checked_in')], 'confirmed'), false);
  assert.equal(registrationsMatch([reg('cancelled'), reg('confirmed')], 'confirmed'), true);
});

test('countMembers counts every person once and leaves accounts without registration to "all"', () => {
  const members = [
    { id: 'stale', registrations: [] },
    { id: 'cancelled', registrations: [reg('cancelled')] },
    { id: 'open', registrations: [reg('pending')] },
    { id: 'two', registrations: [reg('confirmed'), reg('checked_in', 'e2')] },
    { id: 'invited' },
  ];
  const all = (m) => m.registrations ?? [];
  assert.deepEqual(countMembers(members, all), { all: 5, registered: 2, paid: 1 });
  // Scoped to one event, as the page does with a chosen event.
  const e2 = (m) => all(m).filter((r) => r.eventId === 'e2');
  assert.deepEqual(countMembers(members, e2), { all: 5, registered: 1, paid: 1 });
  assert.deepEqual(countMembers([], all), { all: 0, registered: 0, paid: 0 });
});

test('each counter names the filter that lists exactly what it counts', () => {
  assert.deepEqual(MEMBER_COUNTERS.map((c) => [c.key, c.filter]), [['all', ''], ['registered', 'registered'], ['paid', 'paid']]);
});
