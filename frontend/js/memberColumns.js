// Extra columns of the member list (Mitglieder > Spalten): which values a
// cell shows, how it sorts and whether it matches a column filter. Pure
// functions, so they can be tested without the page. The data comes from
// GET /members/columns (already limited to what the viewer may see) plus the
// member object of GET /members for the account columns below.

import { formatFieldValue } from './formFields.js';

export const COLUMN_GROUPS = [
  { source: 'ot', title: 'OT-Infos (Konto)' },
  { source: 'reg', title: 'Anmelde-Infos (pro Event)' },
  { source: 'it', title: 'IT-Infos (Charakter)' },
];

const KIND_LABELS = { invited: 'Eingeladen', managed: 'Verwaltete Person', guest: 'Direktanmeldung', full: 'Vollkonto' };
const memberKind = (m) => {
  if (m.status === 'invited') return KIND_LABELS.invited;
  if (m.managedBy) return KIND_LABELS.managed;
  return m.isGuest ? KIND_LABELS.guest : KIND_LABELS.full;
};

// Account columns every viewer of the list already sees on the member object.
export const ACCOUNT_COLUMNS = [
  { id: 'acc:firstName', source: 'ot', label: 'Vorname', type: 'text', value: (m) => m.firstName },
  { id: 'acc:lastName', source: 'ot', label: 'Nachname', type: 'text', value: (m) => m.lastName },
  { id: 'acc:nickname', source: 'ot', label: 'Rufname', type: 'text', value: (m) => m.nickname },
  { id: 'acc:kind', source: 'ot', label: 'Kontoart', type: 'select', options: Object.values(KIND_LABELS), value: memberKind },
  { id: 'acc:managedBy', source: 'ot', label: 'Verwaltet von', type: 'text', value: (m) => m.managedBy?.name },
  { id: 'acc:playGroup', source: 'ot', label: 'Spielgruppe', type: 'text', value: (m) => m.playGroup?.name },
  { id: 'acc:discord', source: 'ot', label: 'Discord', type: 'text', value: (m) => m.discordUsername },
  { id: 'acc:createdAt', source: 'ot', label: 'Konto angelegt am', type: 'date', value: (m) => m.createdAt },
];

const pad = (n) => String(n).padStart(2, '0');
function formatDate(value, withTime) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const date = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  return withTime ? `${date}, ${pad(d.getHours())}:${pad(d.getMinutes())}` : date;
}

// One displayed value: { text, sort }. `sort` keeps dates and numbers in
// their natural order under a plain string comparison.
export function cellValue(column, raw) {
  if (raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && raw.length === 0)) return { text: '', sort: '' };
  if (column.type === 'date' || column.type === 'datetime') {
    // A plain yyyy-mm-dd (birthdate) is shown as such, without a time-zone shift.
    const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw));
    const text = plain ? `${plain[3]}.${plain[2]}.${plain[1]}` : formatDate(raw, column.type === 'datetime');
    return { text, sort: plain ? String(raw) : new Date(raw).toISOString() };
  }
  const number = typeof raw === 'number' ? raw : Number(raw);
  if (column.type === 'number' && typeof raw !== 'boolean' && Number.isFinite(number)) {
    const text = column.id === 'reg:_amountDue' ? number.toFixed(2).replace('.', ',') : String(number).replace('.', ',');
    // Offset so negatives sort below positives; fixed width for the string compare.
    return { text, sort: (number + 1e9).toFixed(4).padStart(20, '0') };
  }
  if (typeof raw === 'boolean') return raw ? { text: 'Ja', sort: 'Ja' } : { text: '', sort: '' };
  const text = String(formatFieldValue(column, raw) ?? '');
  return { text, sort: text.toLowerCase() };
}

// The lines of one cell. Registration and character columns have one line per
// shown registration (same order as the Event column), so the lines line up
// with it; `shownRegs` is the page's list of those. Without an event filter, a
// member with no registration shows their characters instead.
export function cellLines(column, member, data, { shownRegs, eventChosen }) {
  if (column.source === 'ot') {
    const raw = column.value ? column.value(member) : data?.ot?.[column.key];
    return [cellValue(column, raw)];
  }
  const regs = shownRegs.map((r) => data?.regs?.[r.eventId] ?? {});
  if (column.source === 'reg') return regs.map((r) => cellValue(column, r[column.key]));
  // IT: the character of each shown registration.
  if (regs.length === 0 && !eventChosen) {
    return Object.values(data?.characters ?? {}).map((c) => cellValue(column, c[column.key]));
  }
  return regs.map((r) => cellValue(column, r.characterId ? data?.characters?.[r.characterId]?.[column.key] : undefined));
}

export const EMPTY_FILTER = '(leer)';
export const NOT_EMPTY_FILTER = '(nicht leer)';

// Select-like columns get a dropdown filter with their options, everything
// else a text filter (contains, case-insensitive).
export function filterOptions(column) {
  if (column.type === 'boolean' || column.type === 'checkbox') return ['Ja'];
  if (['select', 'multiselect', 'radio'].includes(column.type) && Array.isArray(column.options)) {
    return column.options.map((o) => (typeof o === 'object' && o !== null ? String(o.label ?? o.value) : String(o)));
  }
  return null;
}

// Does a cell (its lines) match the filter value? Any line may match.
export function matchesFilter(column, lines, filter) {
  if (!filter) return true;
  const texts = lines.map((l) => l.text);
  if (filter === EMPTY_FILTER) return texts.every((t) => !t);
  if (filter === NOT_EMPTY_FILTER) return texts.some(Boolean);
  if (filterOptions(column)) {
    // A multiselect cell reads "A, B": match the option as one of its parts.
    return texts.some((t) => t === filter || t.split(', ').includes(filter));
  }
  const term = filter.trim().toLowerCase();
  return !term || texts.some((t) => t.toLowerCase().includes(term));
}

// Sort key of a cell: the first non-empty line.
export const sortKey = (lines) => lines.find((l) => l.sort)?.sort ?? '';
