// Catalog of system emails that can be overridden with an admin-authored
// template (see backend/emailTemplates/send.js). Every template is written
// for exactly one slot (email_templates.slot) and can only be assigned to
// that slot, because the same placeholder means a different link per slot:
// {{link}} in an invitation sets a first password, in a password reset it
// resets one, in a group invitation it joins a group.
//
// `extraFields` are the slot-specific placeholders available at the TOP
// level of the Handlebars context (e.g. {{link}}), separate from the
// {{account.*}}/{{character.*}} OT/IT fields. `required` ones must appear
// in the template body (a mail without its link is useless); `example` is
// what the admin preview fills in -- a path starting with "/" is prefixed
// with the instance's base URL. `linkSummary` says in one line where the
// mail's link leads, shown next to the slot in the admin UI.
export const EMAIL_SLOT_CATEGORIES = [
  { key: 'access', label: 'Konto & Zugang' },
  { key: 'registration', label: 'Anmeldung & Zahlung' },
  { key: 'orga', label: 'Orga-Hinweise (an die Orga, nicht an Mitglieder)' },
];

const SLOT_DEFINITIONS = [
  {
    key: 'verification',
    category: 'access',
    label: 'E-Mail-Verifizierung',
    description: 'Nach der Selbstregistrierung und beim „Zugangslink senden“ an ein Mitglied, dessen E-Mail noch nicht bestätigt ist.',
    linkSummary: 'Bestätigungslink: bestätigt die E-Mail-Adresse (verify.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'link', label: 'Bestätigungslink (E-Mail bestätigen)', required: true, example: '/verify.html?token=BEISPIEL' },
    ],
  },
  {
    key: 'password_reset',
    category: 'access',
    label: 'Passwort zurücksetzen',
    description: 'Bei „Passwort vergessen“ und beim „Zugangslink senden“ an ein Mitglied mit bestätigter E-Mail.',
    linkSummary: 'Passwort-Link: setzt ein neues Passwort für ein bestehendes Konto (reset-password.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'link', label: 'Link zum Zurücksetzen des Passworts', required: true, example: '/reset-password.html?token=BEISPIEL' },
    ],
  },
  {
    key: 'invitation',
    category: 'access',
    label: 'Einladung (neues Konto)',
    description: 'Wenn die Orga jemanden einlädt oder eine Direktanmeldung in ein Konto umwandelt. Der Empfänger hat noch kein Konto.',
    linkSummary: 'Einladungslink: legt das Konto an und setzt das erste Passwort (set-password.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'link', label: 'Einladungslink (erstes Passwort setzen)', required: true, example: '/set-password.html?token=BEISPIEL' },
    ],
  },
  {
    key: 'group_invitation',
    category: 'access',
    label: 'Gruppeneinladung',
    description: 'Wenn ein Gruppenverwalter jemanden in seine Gruppe einlädt.',
    linkSummary: 'Gruppenlink: bestehendes Konto → Einladung im Konto annehmen (account.html); noch kein Konto → Konto anlegen und Gruppe beitreten (join-group.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'parentName', label: 'Name des einladenden Gruppenverwalters', example: 'Max Mustermann' },
      { key: 'link', label: 'Gruppenlink (annehmen bzw. Konto anlegen)', required: true, example: '/join-group.html?token=BEISPIEL' },
      { key: 'hasAccount', label: 'Wahr, wenn der Empfänger schon ein Konto hat (für {{#if hasAccount}})', example: '' },
    ],
  },
  {
    key: 'guest_access',
    category: 'access',
    label: 'Passwort vergessen bei Direktanmeldung (kein Konto)',
    description: 'Wenn jemand „Passwort vergessen“ nutzt, der sich nur direkt angemeldet hat und deshalb kein Konto und kein Passwort hat.',
    linkSummary: 'Ticketlinks: je Anmeldung die Ticketseite ohne Login (guest-payment.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'tickets', label: 'Liste der Anmeldungen mit Ticketlink', required: true, example: '- Beispiel-Con: https://…/guest-payment.html?token=BEISPIEL' },
      { key: 'hasTickets', label: 'Wahr, wenn mindestens ein Ticketlink vorhanden ist (für {{#if hasTickets}})', example: 'true' },
    ],
  },
  {
    key: 'waitlisted',
    category: 'registration',
    label: 'Auf die Warteliste gesetzt',
    description: 'Wenn das Event bzw. das SC-/NSC-Kontingent voll ist, oder wenn eine Anmeldesperre mit „Auf die Warteliste setzen“ greift.',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'locked', label: 'Wahr, wenn eine Anmeldesperre der Grund ist (für {{#if locked}})', example: '' },
    ],
  },
  {
    key: 'waitlist_promoted',
    category: 'registration',
    label: 'Von der Warteliste nachgerückt',
    supportsAccount: true,
    extraFields: [{ key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' }],
  },
  {
    key: 'ticket_given',
    category: 'registration',
    label: 'Ticket weitergegeben',
    description: 'An die abgebende Person, sobald jemand ihren Weitergabe-Code eingelöst hat.',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'receiverName', label: 'Name der Person, die das Ticket übernommen hat', example: 'Erika Musterfrau' },
      { key: 'refundName', label: 'Wer eine mögliche Erstattung bekommt (leer, wenn nichts bezahlt ist; für {{#if refundName}})', example: 'Max Mustermann' },
      { key: 'stripeOriginal', label: 'Wahr, wenn eine Erstattung über Stripe auf das Zahlungsmittel dieser Person zurückgeht (für {{#if stripeOriginal}})', example: 'true' },
      { key: 'stripeTransfer', label: 'Wahr, wenn über Stripe eine andere Person bezahlt hat und die Orga selbst überweist (für {{#if stripeTransfer}})', example: '' },
    ],
  },
  {
    key: 'ticket_received',
    category: 'registration',
    label: 'Ticket übernommen',
    description: 'An die Person, die ein Ticket per Weitergabe-Code übernommen hat.',
    linkSummary: 'Kontolink: eigene Anmeldung ansehen und ergänzen (account.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'giverName', label: 'Name der Person, die das Ticket abgegeben hat', example: 'Max Mustermann' },
      { key: 'paid', label: 'Wahr, wenn das Ticket schon bezahlt ist (für {{#if paid}})', example: 'true' },
      { key: 'refundName', label: 'Wer eine mögliche Erstattung bekommt (leer, wenn nichts bezahlt ist; für {{#if refundName}})', example: 'Max Mustermann' },
      { key: 'stripeOriginal', label: 'Wahr, wenn eine Erstattung über Stripe auf das Zahlungsmittel dieser Person zurückgeht (für {{#if stripeOriginal}})', example: 'true' },
      { key: 'stripeTransfer', label: 'Wahr, wenn über Stripe eine andere Person bezahlt hat und die Orga selbst überweist (für {{#if stripeTransfer}})', example: '' },
      { key: 'link', label: 'Link zur Anmeldung', required: true, example: '/account.html#anmelden' },
    ],
  },
  {
    key: 'guest_ticket',
    category: 'registration',
    label: 'Direktanmeldung eingegangen (Ticket)',
    description: 'Nach einer Direktanmeldung ohne Konto.',
    linkSummary: 'Ticketlink: Zahlung abschließen und Ticket ansehen, ohne Login (guest-payment.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'link', label: 'Ticketlink (Zahlung & Ticket)', required: true, example: '/guest-payment.html?token=BEISPIEL' },
      { key: 'conPayer', label: 'Wahr bei Con-Zahlern, die vor Ort zahlen (für {{#if conPayer}})', example: '' },
      { key: 'free', label: 'Wahr, wenn das Ticket kostenlos ist (für {{#if free}})', example: '' },
    ],
  },
  {
    key: 'payment_reminder',
    category: 'registration',
    label: 'Zahlungserinnerung',
    linkSummary: 'Zahlungslink: Mitglieder → Anmeldungen im Konto; Direktanmeldungen → Ticketseite (guest-payment.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'amount', label: 'Offener Betrag', example: '45,00 €' },
      { key: 'payUrl', label: 'Zahlungslink', required: true, example: '/account.html?payment=reminder#anmelden' },
    ],
  },
  {
    key: 'payment_received',
    category: 'registration',
    label: 'Zahlung eingegangen',
    linkSummary: 'Ticketlink: Mitglieder → Konto-Übersicht; Direktanmeldungen → Ticketseite (guest-payment.html)',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'link', label: 'Link zum Ticket', required: true, example: '/account.html#dashboard' },
      { key: 'forName', label: 'Name der Person, für die gezahlt wurde, wenn die Mail an ihren Verwalter geht (sonst leer, für {{#if forName}})', example: '' },
    ],
  },
  {
    key: 'guest_deadline',
    category: 'registration',
    label: 'Erinnerung: Preisstufe endet bald (Opt-in)',
    description: 'Vor dem Ende einer Preisstufe an Direktangemeldete, die noch nicht bezahlt und diese Erinnerung bei der Anmeldung angehakt haben. Weil sie freiwillig abonniert wurde, muss jede dieser Erinnerungen einen Link zum Abbestellen enthalten. Andere E-Mail-Arten brauchen ihn nicht.',
    linkSummary: 'Ticketlink zur Zahlung (guest-payment.html) plus Abmelde-Link für diese Erinnerungen',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'deadline', label: 'Ende der Preisstufe (Datum)', example: '31.12.2026' },
      { key: 'link', label: 'Ticketlink (Zahlung & Ticket)', required: true, example: '/guest-payment.html?token=BEISPIEL' },
      { key: 'optoutLink', label: 'Link zum Abbestellen dieser Erinnerungen', required: true, example: '/deadline-optout.html?token=BEISPIEL' },
      { key: 'conPayerNext', label: 'Wahr, wenn danach automatisch Con-Zahlung vor Ort gilt (für {{#if conPayerNext}})', example: '' },
    ],
  },
  {
    key: 'event_deleted',
    category: 'registration',
    label: 'Event abgesagt',
    supportsAccount: true,
    extraFields: [{ key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' }],
  },
  {
    key: 'nsc_dialog_player',
    category: 'registration',
    label: 'Neue Nachricht der Orga im NSC-Dialog',
    linkSummary: 'Kontolink: Anmeldungen im eigenen Konto (account.html#anmelden), Login nötig',
    supportsAccount: true,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'link', label: 'Link zum Konto (Anmeldungen)', required: true, example: '/account.html#anmelden' },
    ],
  },
  {
    key: 'pdf_import_received',
    category: 'registration',
    label: 'PDF-Import: Eingangsbestätigung',
    supportsAccount: false,
    extraFields: [{ key: 'name', label: 'Name des Einsenders', example: 'Erika Musterfrau' }],
  },
  {
    key: 'registration_ot_changed',
    category: 'orga',
    label: 'Anmeldedaten geändert',
    supportsAccount: false,
    extraFields: [
      { key: 'userName', label: 'Name des betroffenen Mitglieds', example: 'Erika Musterfrau' },
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
    ],
  },
  {
    key: 'character_deleted_orga',
    category: 'orga',
    label: 'Charakter mit Anmeldung gelöscht',
    supportsAccount: false,
    extraFields: [
      { key: 'userName', label: 'Name des betroffenen Mitglieds', example: 'Erika Musterfrau' },
      { key: 'characterName', label: 'Name des gelöschten Charakters', example: 'Held der Lande' },
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'consequence', label: 'Folge für die Anmeldung (Text)', example: 'Die Teilnahme entfällt dadurch.' },
    ],
  },
  {
    key: 'registration_withdrawn_orga',
    category: 'orga',
    label: 'Bestätigte Anmeldung zurückgezogen',
    supportsAccount: false,
    extraFields: [
      { key: 'userName', label: 'Name des Mitglieds', example: 'Erika Musterfrau' },
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'paymentInfo', label: 'Zahlungsstand (Text)', example: 'Die Anmeldung war bereits bezahlt.' },
    ],
  },
  {
    key: 'nsc_dialog_staff',
    category: 'orga',
    label: 'Neue Nachricht im NSC-Dialog',
    linkSummary: 'Adminlink: NSC-Dialog im Adminbereich (admin/nsc-dialog.html)',
    supportsAccount: false,
    extraFields: [
      { key: 'userName', label: 'Name des Spielers', example: 'Erika Musterfrau' },
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'link', label: 'Link zum NSC-Dialog', required: true, example: '/admin/nsc-dialog.html' },
    ],
  },
  {
    key: 'unpaid_reminder_orga',
    category: 'orga',
    label: 'Erinnerung: offene Zahlungen (PDF-Anmeldungen)',
    supportsAccount: false,
    extraFields: [
      { key: 'eventName', label: 'Eventname', example: 'Beispiel-Con' },
      { key: 'reminderNumber', label: 'Nummer der Erinnerung', example: '1' },
      { key: 'list', label: 'Liste der Personen mit offener Zahlung', example: '- Erika Musterfrau\n- Max Mustermann' },
    ],
  },
];

// The built-in text of every slot, as a template in the same syntax an admin
// writes. It is what goes out while no template is assigned
// (backend/emailTemplates/send.js renders it with the same `extra` fields),
// and the admin page offers it as the starting point for a new template --
// so an admin sees which links and blocks the system mail carries.
// A paid ticket that changed hands (backend/ticketTransfers): what Stripe can and can't do with a refund.
const STRIPE_ORIGINAL = 'Bezahlt wurde über Stripe, die Erstattung kommt deshalb auf das Zahlungsmittel zurück, mit dem bezahlt wurde.';
const STRIPE_TRANSFER = 'Bezahlt wurde über Stripe. Stripe kann nur auf das Zahlungsmittel erstatten, mit dem ursprünglich bezahlt wurde, und das gehört einer anderen Person. Die Orga überweist {{refundName}} das Geld deshalb selbst und fragt dafür nach der Bankverbindung.';

const DEFAULT_TEXTS = {
  verification: {
    subject: 'Bitte bestätige deine E-Mail-Adresse',
    body: 'Bitte bestätige deine E-Mail-Adresse: {{link}}',
  },
  password_reset: {
    subject: 'Passwort zurücksetzen',
    body: 'Setze dein Passwort zurück: {{link}}',
  },
  invitation: {
    subject: 'Du wurdest zu Pakyrion eingeladen',
    body: 'Du wurdest eingeladen. Setze dein Passwort, um loszulegen: {{link}}',
  },
  group_invitation: {
    subject: '{{parentName}} lädt dich in eine Gruppe ein',
    body: '{{#if hasAccount}}{{parentName}} hat dich eingeladen, einer Gruppe beizutreten. Bestätige oder lehne die Einladung in deinem Konto ab: {{link}}'
      + '{{else}}{{parentName}} hat dich zu Pakyrion eingeladen. Lege hier dein Konto an, du kommst dabei direkt in die Gruppe: {{link}}{{/if}}',
  },
  guest_access: {
    subject: 'Deine Anmeldung – du hast kein Konto mit Passwort',
    body: 'Du hast „Passwort vergessen“ angefragt. Zu dieser Adresse gibt es nur eine Direktanmeldung ohne Konto und daher auch kein Passwort. '
      + '{{#if hasTickets}}Deine Tickets findest du hier, ganz ohne Login:\n\n{{tickets}}\n\nWenn du ein eigenes Konto möchtest, öffne einen der Links und wähle unten „Konto anlegen“.'
      + '{{else}}Wenn du ein eigenes Konto möchtest, wende dich an die Orga – sie kann deine Anmeldung in ein Konto umwandeln.{{/if}}',
  },
  waitlisted: {
    subject: 'Warteliste: {{eventName}}',
    body: 'Deine Anmeldung für "{{eventName}}" ist eingegangen'
      + '{{#if locked}}. Die Anmeldung ist derzeit gesperrt, deshalb stehst du auf der Warteliste. Du wirst benachrichtigt, sobald du nachrückst.'
      + '{{else}}, das Event ist aber bereits ausgebucht. Du stehst auf der Warteliste und wirst benachrichtigt, sobald ein Platz frei wird.{{/if}}',
  },
  waitlist_promoted: {
    subject: 'Ein Platz ist frei geworden: {{eventName}}',
    body: 'Für "{{eventName}}" ist ein Platz frei geworden — deine Anmeldung wurde von der Warteliste in die reguläre Anmeldung übernommen und wird nun wie gewohnt von der Orga bearbeitet.',
  },
  ticket_given: {
    subject: 'Dein Ticket wurde übernommen: {{eventName}}',
    body: '{{receiverName}} hat dein Ticket für "{{eventName}}" übernommen. Du bist damit nicht mehr angemeldet. '
      + 'Den Ausgleich des Ticketpreises klärt ihr direkt untereinander.{{#if refundName}} Sollte die Orga den Preis später erstatten, geht das Geld an {{refundName}}.{{/if}}{{#if stripeOriginal}} ' + STRIPE_ORIGINAL + '{{/if}}{{#if stripeTransfer}} ' + STRIPE_TRANSFER + '{{/if}}',
  },
  ticket_received: {
    subject: 'Du hast ein Ticket übernommen: {{eventName}}',
    body: 'Du hast das Ticket von {{giverName}} für "{{eventName}}" übernommen. '
      + '{{#if paid}}Es ist bereits bezahlt. Den Ausgleich des Ticketpreises klärt ihr direkt untereinander.{{else}}Es ist noch nicht bezahlt.{{/if}}{{#if refundName}} Sollte die Orga den Preis später erstatten, geht das Geld an {{refundName}}.{{/if}}{{#if stripeOriginal}} ' + STRIPE_ORIGINAL + '{{/if}}{{#if stripeTransfer}} ' + STRIPE_TRANSFER + '{{/if}}'
      + ' Bitte prüfe deine Angaben und trage, falls nötig, deinen Charakter nach: {{link}}',
  },
  guest_ticket: {
    subject: 'Dein Ticket für {{eventName}}',
    body: 'Deine Anmeldung für "{{eventName}}" ist eingegangen. '
      + '{{#if free}}Hier findest du dein Ticket: {{link}}'
      + '{{else if conPayer}}Du bist als Con-Zahler angemeldet und bezahlst vor Ort beim Check-In. Dein Ticket findest du hier: {{link}}'
      + '{{else}}Falls die Bezahlung gerade nicht geklappt hat oder du sie später abschließen möchtest, geht es hier weiter – nach der Zahlung findest du dort auch dein Ticket: {{link}}{{/if}}',
  },
  payment_reminder: {
    subject: 'Zahlungserinnerung: {{eventName}}',
    body: 'Für deine Anmeldung zu "{{eventName}}" ist noch ein Betrag von {{amount}} offen. Bezahlen: {{payUrl}}',
  },
  payment_received: {
    subject: 'Zahlung eingegangen: {{eventName}}{{#if forName}} ({{forName}}){{/if}}',
    body: '{{#if forName}}Wir haben die Zahlung für {{forName}} zu "{{eventName}}" erhalten, danke! Das Ticket findest du in deinem Konto: {{link}}'
      + '{{else}}Wir haben deine Zahlung für "{{eventName}}" erhalten, danke! Dein Ticket findest du hier: {{link}}{{/if}}',
  },
  guest_deadline: {
    subject: 'Preisstufe endet am {{deadline}}: {{eventName}}',
    body: 'Für "{{eventName}}" endet am {{deadline}} die aktuelle Preisstufe. Du hast noch nicht bezahlt. '
      + '{{#if conPayerNext}}Danach wirst du automatisch als Con-Zahler geführt: Das Ticket bleibt gültig, der Preis ist höher und wird vor Ort beim Check-In bezahlt.'
      + '{{else}}Danach gilt der nächste, höhere Preis.{{/if}}'
      + ' Jetzt zahlen oder Ticket ansehen: {{link}}\n\nKeine Erinnerungen mehr erhalten: {{optoutLink}}',
  },
  event_deleted: {
    subject: 'Event abgesagt: {{eventName}}',
    body: 'Das Event "{{eventName}}" wurde abgesagt und gelöscht. Deine Anmeldung dafür wurde entfernt.',
  },
  nsc_dialog_player: {
    subject: 'Neue Nachricht zu deiner NSC-Anmeldung: {{eventName}}',
    body: 'Die Orga hat dir im NSC-Dialog zu "{{eventName}}" geschrieben. Lies und antworte in deinem Konto: {{link}}',
  },
  pdf_import_received: {
    subject: 'Deine Anmeldung ist eingegangen',
    body: 'Hallo {{name}}, deine Anmeldung per PDF ist bei uns eingegangen. Wir melden uns, sobald sie bearbeitet wurde.',
  },
  registration_ot_changed: {
    subject: 'Anmeldungsdaten geändert: {{eventName}}',
    body: 'Die Con-Tage/Unterbringung/Handwerk/Anreise/Opt-Out-Angaben der Anmeldung von {{userName}} für "{{eventName}}" wurden nachträglich geändert.',
  },
  character_deleted_orga: {
    subject: 'Charakter gelöscht: {{characterName}} ({{eventName}})',
    body: '{{userName}} hat den Charakter "{{characterName}}" gelöscht. {{consequence}}',
  },
  registration_withdrawn_orga: {
    subject: 'Abmeldung: {{userName}} ({{eventName}})',
    body: '{{userName}} hat sich von "{{eventName}}" abgemeldet (Anmeldung war bestätigt). {{paymentInfo}} Bitte manuell prüfen, insbesondere eine Erstattung der Ticketgebühr.',
  },
  nsc_dialog_staff: {
    subject: 'Neue NSC-Nachricht: {{eventName}}',
    body: '{{userName}} hat im NSC-Dialog zu "{{eventName}}" geschrieben. Antworten: {{link}}',
  },
  unpaid_reminder_orga: {
    subject: 'Offene Zahlungen: {{eventName}} (Erinnerung {{reminderNumber}})',
    body: 'Für "{{eventName}}" haben folgende per PDF angemeldete Personen noch nicht gezahlt:\n\n{{list}}\n\nBitte schreibt sie ggf. noch einmal an.',
  },
};

export const EMAIL_SLOTS = SLOT_DEFINITIONS.map((slot) => ({ ...slot, defaultText: DEFAULT_TEXTS[slot.key] }));

export const EMAIL_SLOT_KEYS = EMAIL_SLOTS.map((s) => s.key);

export function getEmailSlot(key) {
  return EMAIL_SLOTS.find((s) => s.key === key) ?? null;
}

function mentions(source, key) {
  return new RegExp(`\\{\\{\\{?\\s*${key}\\s*\\}?\\}\\}`).test(source ?? '');
}

// Required placeholders of `slotKey` that `body` never uses -- empty when
// the template is complete (or the slot has none).
export function missingRequiredFields(slotKey, body) {
  const slot = getEmailSlot(slotKey);
  if (!slot) return [];
  return slot.extraFields.filter((f) => f.required && !mentions(body, f.key));
}

// Fills every slot-specific placeholder with its example value, so an admin
// preview shows which kind of link the real mail will carry.
export function exampleExtraFields(slotKey, base) {
  const slot = getEmailSlot(slotKey);
  if (!slot) return {};
  return Object.fromEntries(slot.extraFields.map((f) => [
    f.key,
    typeof f.example === 'string' && f.example.startsWith('/') ? `${base}${f.example}` : (f.example ?? ''),
  ]));
}
