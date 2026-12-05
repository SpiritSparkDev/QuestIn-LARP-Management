// Mitglieder list: the Anmeldestatus filter and the three counters above the
// list (Alle / Angemeldet / Bestätigt) share these rules, so a counter always
// shows exactly what a click on it lists.

// Counters, in display order. `filter` is the Anmeldestatus filter value a
// click sets. Keys are kept in sync by hand with MEMBER_COUNT_MODES in
// backend/appSettings/routes.js.
export const MEMBER_COUNTERS = [
  { key: 'all', filter: '', label: 'Alle', noun: 'Mitglieder' },
  { key: 'registered', filter: 'registered', label: 'Angemeldet', noun: 'angemeldete Mitglieder' },
  { key: 'paid', filter: 'paid', label: 'Bestätigt (bezahlt)', noun: 'bestätigte Mitglieder' },
];

const NOT_REGISTERED = ['cancelled', 'waitlisted'];
// Bestätigt stays true once the person is checked in or out again.
const PAID = ['confirmed', 'checked_in', 'checked_out'];

// `regs`: the member's registrations in scope (of the chosen event, or all).
export function registrationsMatch(regs, filter) {
  switch (filter) {
    case '': case undefined: case null: return true;
    case 'registered': return regs.some((r) => !NOT_REGISTERED.includes(r.status));
    case 'paid': return regs.some((r) => PAID.includes(r.status));
    case 'none': return regs.length === 0;
    default: return regs.some((r) => r.status === filter);
  }
}

// { all, registered, paid } over `members`; every person counts once.
export function countMembers(members, regsOf) {
  const counts = {};
  for (const { key, filter } of MEMBER_COUNTERS) {
    counts[key] = members.filter((m) => registrationsMatch(regsOf(m), filter)).length;
  }
  return counts;
}
