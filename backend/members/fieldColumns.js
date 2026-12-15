import { query } from '../db.js';
import { decryptFieldBlob as decryptAccountBlob } from '../accountFields.js';
import { decryptFieldBlob as decryptRegistrationBlob } from '../registrationFields.js';
import { getAccountFieldSchema } from '../accountFieldSchema/repository.js';
import { getRegistrationFieldSchema } from '../registrationFieldSchema/repository.js';
import { getChildFieldSchema } from '../childFieldSchema/repository.js';
import { getScCharacterSchema } from '../scSchema/repository.js';
import { getAppSettings } from '../appSettings/repository.js';
import { tentText } from '../registrations/repository.js';
import { isSensitiveField } from './exportCsv.js';

// Extra columns for the member list ("Spalten"): OT fields of the account,
// registration data per event and IT fields of the character played there.
// What a viewer gets follows the existing rules, enforced here and not in the
// browser:
// - OT and registration fields: only keys in the viewer's group accountFields
//   (same rule as the edit dialog and the check-in list); fields marked
//   sensitive (health data) additionally need can_export_sensitive, because
//   this table shows them for every member at once, like the CSV export.
// - Character fields: everything for staff who may override check-in status,
//   otherwise only fields marked public (characters/visibility.js).

const PAYMENT_METHOD_LABELS = { stripe_card: 'Karte', stripe_paypal: 'PayPal', bank_transfer: 'Überweisung', sumup: 'SumUp', paypal: 'PayPal', stripe_klarna: 'Klarna', stripe_sepa_debit: 'SEPA-Lastschrift', stripe_bank_transfer: 'Überweisung (Stripe)' };

// Built-in registration columns (not part of any schema). Keys start with "_"
// so they can never collide with an admin-defined field key.
const REGISTRATION_BUILTINS = [
  { key: '_registeredAt', label: 'Angemeldet am', type: 'datetime' },
  { key: '_priceGroup', label: 'Teilnahmegruppe', type: 'text' },
  { key: '_conPayer', label: 'Con-Zahler', type: 'boolean' },
  { key: '_amountDue', label: 'Betrag (€)', type: 'number' },
  { key: '_paidAt', label: 'Bezahlt am', type: 'datetime' },
  { key: '_paymentMethod', label: 'Zahlungsart', type: 'text' },
  { key: '_extras', label: 'Extras', type: 'text' },
  { key: '_lodging', label: 'Unterkunft', type: 'text', addon: 'lodging' },
  { key: '_waiverAcceptedAt', label: 'Haftungsausschluss bestätigt am', type: 'datetime' },
  { key: '_checkedInAt', label: 'Eingecheckt um', type: 'datetime' },
  { key: '_checkedOutAt', label: 'Ausgecheckt um', type: 'datetime' },
];

const columnOf = (source, field) => ({
  id: `${source}:${field.key}`,
  source,
  key: field.key,
  label: field.label ?? field.key,
  type: field.type ?? 'text',
  ...(Array.isArray(field.options) ? { options: field.options } : {}),
});

// The columns a viewer may pick, grouped by source (ot, reg, it).
export function memberFieldColumns({ accountSchema, registrationSchema, childSchema, characterSchema, viewer, settings }) {
  const allowed = new Set(viewer.group.accountFields ?? []);
  const maySeeSensitive = viewer.group.canExportSensitive === true;
  const visible = (f) => allowed.has(f.key) && (maySeeSensitive || !isSensitiveField(f));
  const seen = new Set();
  const registrationFields = [...registrationSchema, ...(settings.childrenEnabled ? childSchema : [])]
    .filter((f) => !seen.has(f.key) && seen.add(f.key));
  const fullCharacters = viewer.group.canOverrideCheckinStatus === true;
  return [
    ...accountSchema.filter(visible).map((f) => columnOf('ot', f)),
    ...REGISTRATION_BUILTINS.filter((f) => !f.addon || (f.addon === 'lodging' && settings.lodgingEnabled)).map((f) => columnOf('reg', f)),
    ...registrationFields.filter(visible).map((f) => columnOf('reg', f)),
    columnOf('it', { key: '_name', label: 'Charaktername', type: 'text' }),
    ...characterSchema.filter((f) => fullCharacters || f.public === true).map((f) => columnOf('it', f)),
  ];
}

const pick = (data, keys) => {
  const out = {};
  for (const key of keys) if (data?.[key] !== undefined && data[key] !== null && data[key] !== '') out[key] = data[key];
  return out;
};

const extrasText = (catalog, booked) => Object.entries(booked ?? {})
  .filter(([, quantity]) => quantity > 0)
  .map(([id, quantity]) => `${quantity}× ${(catalog ?? []).find((e) => e.id === id)?.name ?? 'Unbekanntes Extra'}`)
  .join(', ');

// Column definitions plus the values per member:
// { columns, values: { [userId]: { ot: {}, regs: { [eventId]: { ...fields, characterId } }, characters: { [id]: { _name, ... } } } } }
// Only keys of the returned columns are ever included.
export async function listMemberFieldValues(viewer, userIds) {
  const [accountSchema, registrationSchema, childSchema, characterSchema, settings] = await Promise.all([
    getAccountFieldSchema(), getRegistrationFieldSchema(), getChildFieldSchema(), getScCharacterSchema(), getAppSettings(),
  ]);
  const columns = memberFieldColumns({ accountSchema, registrationSchema, childSchema, characterSchema, viewer, settings });
  const keysOf = (source) => columns.filter((c) => c.source === source && !c.key.startsWith('_')).map((c) => c.key);
  const otKeys = keysOf('ot');
  const regKeys = keysOf('reg');
  const itKeys = keysOf('it');
  const builtin = new Set(columns.filter((c) => c.source === 'reg' && c.key.startsWith('_')).map((c) => c.key));

  const values = {};
  const entry = (id) => (values[id] ??= { ot: {}, regs: {}, characters: {} });
  if (userIds.length === 0) return { columns, values };

  if (otKeys.length) {
    const { rows } = await query('SELECT id, account_data_enc FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    for (const r of rows) entry(r.id).ot = pick(decryptAccountBlob(r.account_data_enc), otKeys);
  }

  const { rows: regs } = await query(
    `SELECT r.user_id, r.event_id, r.character_id, r.created_at, r.price_group, r.con_payer, r.amount_due_cents, r.paid_at,
            r.extras, e.extras AS event_extras, l.name AS lodging_name, r.lodging_details, r.waiver_accepted_at,
            r.checked_in_at, r.checked_out_at, r.registration_data_enc, latest_payment.method AS payment_method
     FROM registrations r
     JOIN events e ON e.id = r.event_id
     LEFT JOIN event_lodgings l ON l.id = r.lodging_id
     LEFT JOIN LATERAL (
       SELECT method FROM payments p WHERE p.event_id = r.event_id AND p.user_id = r.user_id ORDER BY p.created_at DESC LIMIT 1
     ) latest_payment ON true
     WHERE r.user_id = ANY($1::uuid[])`,
    [userIds]
  );
  for (const r of regs) {
    const all = {
      _registeredAt: r.created_at,
      _priceGroup: r.price_group,
      _conPayer: r.con_payer === true ? true : undefined,
      _amountDue: r.amount_due_cents == null ? undefined : r.amount_due_cents / 100,
      _paidAt: r.paid_at,
      _paymentMethod: r.payment_method ? (PAYMENT_METHOD_LABELS[r.payment_method] ?? r.payment_method) : undefined,
      _extras: extrasText(r.event_extras, r.extras),
      _lodging: r.lodging_name ? `${r.lodging_name}${r.lodging_details ? ` (${tentText(r.lodging_details)})` : ''}` : undefined,
      _waiverAcceptedAt: r.waiver_accepted_at,
      _checkedInAt: r.checked_in_at,
      _checkedOutAt: r.checked_out_at,
    };
    entry(r.user_id).regs[r.event_id] = {
      ...pick(all, [...builtin]),
      ...pick(regKeys.length ? decryptRegistrationBlob(r.registration_data_enc) : {}, regKeys),
      ...(r.character_id ? { characterId: r.character_id } : {}),
    };
  }

  const { rows: characters } = await query(
    'SELECT id, user_id, name, data FROM characters WHERE user_id = ANY($1::uuid[]) ORDER BY created_at',
    [userIds]
  );
  for (const c of characters) entry(c.user_id).characters[c.id] = { _name: c.name, ...pick(c.data, itKeys) };

  return { columns, values };
}
