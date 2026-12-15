import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_COLUMNS, cellValue, cellLines, matchesFilter, filterOptions, sortKey, EMPTY_FILTER, NOT_EMPTY_FILTER } from '../../frontend/js/memberColumns.js';

const col = (id, type = 'text', extra = {}) => {
  const [source, key] = id.split(':');
  return { id, source, key, label: key, type, ...extra };
};

test('cellValue formats dates, numbers, booleans and lists, and sorts them naturally', () => {
  assert.deepEqual(cellValue(col('ot:birthdate', 'date'), '1990-03-07'), { text: '07.03.1990', sort: '1990-03-07' });
  assert.equal(cellValue(col('reg:_amountDue', 'number'), 45).text, '45,00');
  assert.ok(cellValue(col('ot:n', 'number'), 9).sort < cellValue(col('ot:n', 'number'), 10).sort);
  assert.ok(cellValue(col('ot:n', 'number'), -5).sort < cellValue(col('ot:n', 'number'), 1).sort);
  assert.equal(cellValue(col('ot:n', 'number'), '12').text, '12');
  assert.deepEqual(cellValue(col('reg:_conPayer', 'boolean'), true), { text: 'Ja', sort: 'Ja' });
  assert.deepEqual(cellValue(col('ot:x'), null), { text: '', sort: '' });
  assert.equal(cellValue(col('ot:x', 'multiselect'), ['A', 'B']).text, 'A, B');
});

test('cellLines: OT once, registration and character values once per shown registration', () => {
  const data = {
    ot: { phone: '0123' },
    regs: { e1: { travelMethod: 'Bahn', characterId: 'c1' }, e2: { travelMethod: 'Auto' } },
    characters: { c1: { _name: 'Alrik', volk: 'Zwerg' }, c2: { _name: 'Bela' } },
  };
  const member = { firstName: 'Ana' };
  const both = { shownRegs: [{ eventId: 'e1' }, { eventId: 'e2' }], eventChosen: false };
  assert.deepEqual(cellLines(col('ot:phone'), member, data, both).map((l) => l.text), ['0123']);
  assert.deepEqual(cellLines(ACCOUNT_COLUMNS[0], member, data, both).map((l) => l.text), ['Ana']);
  assert.deepEqual(cellLines(col('reg:travelMethod'), member, data, both).map((l) => l.text), ['Bahn', 'Auto']);
  assert.deepEqual(cellLines(col('it:_name'), member, data, both).map((l) => l.text), ['Alrik', '']);
  // No registration and no event chosen: all characters of the member.
  assert.deepEqual(cellLines(col('it:_name'), member, data, { shownRegs: [], eventChosen: false }).map((l) => l.text), ['Alrik', 'Bela']);
  assert.deepEqual(cellLines(col('it:_name'), member, data, { shownRegs: [], eventChosen: true }), []);
});

test('matchesFilter: text contains, options exact (also inside a multiselect), empty and not empty', () => {
  const lines = (...texts) => texts.map((text) => ({ text, sort: text }));
  assert.equal(matchesFilter(col('ot:x'), lines('Bahn'), 'ah'), true);
  assert.equal(matchesFilter(col('ot:x'), lines('Bahn'), 'auto'), false);
  assert.equal(matchesFilter(col('ot:x'), lines('', 'Auto'), 'auto'), true);
  const select = col('ot:s', 'multiselect', { options: ['A', 'B'] });
  assert.deepEqual(filterOptions(select), ['A', 'B']);
  assert.equal(matchesFilter(select, lines('A, B'), 'B'), true);
  assert.equal(matchesFilter(select, lines('AB'), 'B'), false);
  assert.equal(matchesFilter(col('ot:x'), lines(''), EMPTY_FILTER), true);
  assert.equal(matchesFilter(col('ot:x'), lines('x'), EMPTY_FILTER), false);
  assert.equal(matchesFilter(col('ot:x'), lines('', 'x'), NOT_EMPTY_FILTER), true);
  assert.equal(matchesFilter(col('ot:x'), lines('x'), ''), true);
});

test('sortKey takes the first non-empty line', () => {
  assert.equal(sortKey([{ text: '', sort: '' }, { text: 'b', sort: 'b' }]), 'b');
  assert.equal(sortKey([]), '');
});
