import { router } from '../routes.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requireMenu, requireAnyMenu } from '../middleware/authorize.js';
import { readJsonBody, readRawBody } from '../httpBody.js';
import { logger } from '../logger.js';
import { query } from '../db.js';
import { displayName } from '../displayName.js';
import { getEvent } from '../events/repository.js';
import { baseUrl, getTransporterAndFrom, sendPaymentReminderEmail } from '../auth/mailer.js';
import crypto from 'node:crypto';
import { isOffline } from '../appMode.js';
import { getStripeClient } from './stripeClient.js';
import { getSumupConfig, createSumupCheckout, getSumupCheckout } from './sumupClient.js';
import { getPaypalConfig, createPaypalOrder, capturePaypalOrder, completedCapture, isPaypalOrderId } from './paypalClient.js';
import { getPaymentSettingsForUse, getPaymentSettings, getBankInfo, getBankReferenceTemplate, getBankGroupReferenceTemplate } from '../paymentSettings/repository.js';
import { buildPaymentReference, buildGroupPaymentReference } from './reference.js';
import { ticketHolder } from '../ticketTransfers/holder.js';
import { canRegisterFor } from '../managedPersons/repository.js';
import { getAppSettings } from '../appSettings/repository.js';
import { topUpFromStripe, findActiveAccountForUser } from '../tavern/repository.js';
import {
  setAmountDue, setDiscount, markPaidManually, markTransferNotified, clearTransferNotified, listOverdueTransfers, markUnpaid, recordSuccessfulStripePayment,
  createGroupPayment, recordGroupPayment, rememberGroupTransfer,
  getRegistrationByPaymentToken, refundPayment, listUnpaidRegistrationsForEvent, setGuestPaymentToken,
} from './repository.js';

const OFFLINE_PAYMENT = { status: 409, body: { error: 'Im Offline-Modus ist keine Online-Zahlung möglich. Bitte per Überweisung oder vor Ort bezahlen.' } };
const CHECKOUT_METHODS = ['card', 'paypal', 'bank_transfer', 'klarna', 'sepa_debit', 'sumup', 'paypal_direct'];
const CHECKOUT_METHOD_ERROR = `method must be one of: ${CHECKOUT_METHODS.join(', ')}`;
// The only methods whose ledger entry the tavern top-up knows (see TAVERN_LEDGER_METHODS).
const TAVERN_STRIPE_METHODS = ['card', 'paypal', 'bank_transfer'];
// Provider reference of one payment for several people: "G:<group_payments.id>".
const GROUP_REFERENCE_PREFIX = 'G:';

// Stripe bank transfer (customer_balance) is a delayed-notification method
// that requires an existing Customer on the Checkout Session; a fresh
// Customer per session also gets a fresh virtual IBAN, so a transfer can
// only ever match this one payment.
async function bankTransferSessionParams(userId, eventId, stripe) {
  const { rows } = await query('SELECT email, first_name, last_name FROM users WHERE id = $1', [userId]);
  const customer = await stripe.customers.create({
    email: rows[0]?.email,
    name: [rows[0]?.first_name, rows[0]?.last_name].filter(Boolean).join(' ') || undefined,
    metadata: { eventId, userId },
  });
  return {
    customer: customer.id,
    payment_method_types: ['customer_balance'],
    payment_method_options: {
      customer_balance: {
        funding_type: 'bank_transfer',
        bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'DE' } },
      },
    },
  };
}

// 'checkout.session.completed' only means the customer submitted the form;
// for delayed methods the money arrives later (checkout.session.async_payment_succeeded).
function stripeMethodForSession(session) {
  const types = session.payment_method_types ?? [];
  if (types.includes('customer_balance')) return 'stripe_bank_transfer';
  if (types.includes('paypal')) return 'stripe_paypal';
  if (types.includes('klarna')) return 'stripe_klarna';
  if (types.includes('sepa_debit')) return 'stripe_sepa_debit';
  return 'stripe_card';
}

// Shared by the authenticated (session-owned) and guest (payment-token-owned)
// checkout routes below -- everything except how the caller was authorized
// and where Stripe redirects afterward is identical.
async function createCheckoutSession({
  eventId, userId, method, amountDueCents, successUrl, cancelUrl,
  clientReferenceId = `${eventId}:${userId}`, productLabel = 'Teilnahmegebühr', description,
}) {
  if (method === 'sumup') return createSumupSession({ eventId, userId, amountDueCents, successUrl, productLabel, description, clientReferenceId });
  if (method === 'paypal_direct') return createPaypalSession({ eventId, userId, amountDueCents, successUrl, cancelUrl, productLabel, description, clientReferenceId });
  // Only the Stripe methods the admin switched on can be started.
  const stripeSettings = await getPaymentSettingsForUse();
  if (!stripeSettings.stripeEnabled || !stripeSettings.stripeMethods.includes(method)) return null;
  const stripe = await getStripeClient();
  if (!stripe) return null;
  const event = await getEvent(eventId);
  const methodParams = method === 'bank_transfer'
    ? await bankTransferSessionParams(userId, eventId, stripe)
    : { payment_method_types: [method] };
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    ...methodParams,
    line_items: [{
      price_data: {
        currency: 'eur',
        unit_amount: amountDueCents,
        product_data: { name: `${productLabel} – ${event?.name ?? 'Event'}` },
      },
      quantity: 1,
    }],
    client_reference_id: clientReferenceId,
    payment_intent_data: { description: description ?? await paymentDescription(eventId, userId, productLabel) },
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
  return session;
}

router.post('/events/:eventId/registrations/:userId/checkout-session', requireAuth(async ({ req, params, user }) => {
  if (params.userId !== user.id && !(await canRegisterFor(params.userId, user.id))) {
    return { status: 403, body: { error: 'forbidden' } };
  }
  if (isOffline()) return OFFLINE_PAYMENT;
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  if (body.method !== 'auto' && !CHECKOUT_METHODS.includes(body.method)) return { status: 400, body: { error: CHECKOUT_METHOD_ERROR } };

  const { rows } = await query(
    'SELECT amount_due_cents, paid_at, con_payer FROM registrations WHERE event_id = $1 AND user_id = $2',
    [params.eventId, params.userId]
  );
  if (rows.length === 0) return { status: 404, body: { error: 'registration not found' } };
  if (!(await getEvent(params.eventId))?.payments_open) return { status: 409, body: { error: 'Zahlungen sind für dieses Event noch nicht freigegeben.' } };
  if (rows[0].con_payer) return { status: 409, body: { error: 'Als Con-Zahler bezahlst du vor Ort beim Check-In.' } };
  if (rows[0].amount_due_cents == null) return { status: 400, body: { error: 'Für diese Anmeldung ist kein Betrag hinterlegt.' } };
  if (rows[0].paid_at) return { status: 409, body: { error: 'Bereits bezahlt.' } };

  const method = body.method === 'auto' ? await firstOnlineMethod() : body.method;
  if (!method) return { status: 409, body: { error: await noOnlinePaymentMessage() } };

  const resolvedBaseUrl = await baseUrl();
  const session = await createCheckoutSession({
    eventId: params.eventId,
    userId: params.userId,
    method,
    amountDueCents: rows[0].amount_due_cents,
    successUrl: `${resolvedBaseUrl}/account.html?payment=success#anmelden`,
    cancelUrl: `${resolvedBaseUrl}/account.html?payment=cancelled#anmelden`,
  });
  if (!session) return { status: 502, body: { error: 'Zahlungen sind aktuell nicht konfiguriert.' } };
  return { status: 200, body: { url: session.url } };
}));

// Guest counterpart of the route above: a guest has no session (no
// password, can't log in), so ownership is proven by possessing the
// single-purpose token mailed to them at registration time
// (backend/guestRegistrations/routes.js) instead of by `requireAuth`. The
// authenticated route's own ownership check (`params.userId !== user.id`)
// is untouched -- this is a separate, thin sibling route, not a
// modification of it.
router.get('/public/registrations/:token', async ({ params }) => {
  const registration = await getRegistrationByPaymentToken(params.token);
  if (!registration) return { status: 404, body: { error: 'Ungültiger Link.' } };
  if (new Date(registration.paymentTokenExpiresAt) < new Date()) {
    return { status: 410, body: { error: 'Dieser Zahlungslink ist abgelaufen.' } };
  }
  const event = await getEvent(registration.eventId);
  // Same rule as the ticket in the account: paid, free or Con-Zahler.
  const ticketAllowed = Boolean(event?.code) && (
    Boolean(registration.paidAt) || registration.conPayer || registration.amountDueCents === 0
  );
  let ticket = null;
  if (ticketAllowed) {
    const { rows } = await query(
      'SELECT u.first_name, u.last_name, u.nickname, g.key AS group_key FROM users u JOIN groups g ON g.id = u.group_id WHERE u.id = $1',
      [registration.userId]
    );
    const u = rows[0];
    ticket = {
      participant: displayName({ firstName: u.first_name, lastName: u.last_name, nickname: u.nickname }),
      role: 'Ticket',
      eventDate: event.event_date,
      scanCode: `${event.code}-${u.group_key}-${registration.userId}`,
      conPayer: registration.conPayer && !registration.paidAt,
    };
  }
  // Open amount: what the page needs to pay -- an online method if one is set up, always the bank data.
  const open = !registration.paidAt && registration.amountDueCents > 0 && !registration.conPayer && Boolean(event?.payments_open);
  let payment = null;
  if (open) {
    const bank = await getBankInfo();
    const { rows } = await query('SELECT first_name, last_name FROM users WHERE id = $1', [registration.userId]);
    payment = {
      onlineAvailable: (await firstOnlineMethod()) !== null,
      transferNotifiedAt: (await query('SELECT transfer_notified_at FROM registrations WHERE event_id = $1 AND user_id = $2', [registration.eventId, registration.userId])).rows[0]?.transfer_notified_at ?? null,
      contactEmail: bank.contactEmail,
      paypalMeUrl: bank.paypalMeUrl,
      bank: bank.bankIban ? {
        iban: bank.bankIban, bic: bank.bankBic, accountHolder: bank.bankAccountHolder, qrEnabled: bank.bankQrEnabled,
        reference: buildPaymentReference(registration.eventId, registration.userId, { code: event.code, eventName: event.name, role: registration.conRole, firstName: rows[0]?.first_name, lastName: rows[0]?.last_name, template: await getBankReferenceTemplate() }),
      } : null,
    };
  }
  return {
    status: 200,
    body: {
      eventName: event?.name ?? 'Event',
      amountDueCents: registration.amountDueCents,
      paid: Boolean(registration.paidAt),
      ticket,
      payment,
    },
  };
});

// "Ich habe überwiesen" for a guest: the token proves who they are.
router.post('/public/registrations/:token/transfer-notice', async ({ params }) => {
  const registration = await getRegistrationByPaymentToken(params.token);
  if (!registration) return { status: 404, body: { error: 'Ungültiger Link.' } };
  if (new Date(registration.paymentTokenExpiresAt) < new Date()) {
    return { status: 410, body: { error: 'Dieser Zahlungslink ist abgelaufen.' } };
  }
  if (!(await getEvent(registration.eventId))?.payments_open) return { status: 409, body: { error: 'Zahlungen sind für dieses Event noch nicht freigegeben.' } };
  const notifiedAt = await markTransferNotified(registration.eventId, registration.userId, registration.userId);
  if (!notifiedAt) return { status: 409, body: { error: 'Für diese Anmeldung ist keine offene Zahlung hinterlegt.' } };
  return { status: 200, body: { transferNotifiedAt: notifiedAt } };
});

// "Please ask the Orga", with the address if one is set.
async function noOnlinePaymentMessage() {
  const { contactEmail } = await getBankInfo();
  return `Aktuell ist keine Online-Zahlung eingerichtet. Bitte melde dich bei der Orga${contactEmail ? ` (${contactEmail})` : ''}.`;
}

// The guest payment page has no method picker: it takes the first online method that is set up.
async function firstOnlineMethod() {
  const forUse = await getPaymentSettingsForUse();
  const stripeMethods = forUse.stripeEnabled && (await getStripeClient()) ? forUse.stripeMethods : [];
  const candidates = [
    ['card', stripeMethods.includes('card')],
    ['paypal_direct', Boolean((await getPaypalConfig())?.enabled)],
    ['sumup', Boolean((await getSumupConfig())?.enabled)],
    ['paypal', stripeMethods.includes('paypal')],
    ['klarna', stripeMethods.includes('klarna')],
    ['bank_transfer', stripeMethods.includes('bank_transfer')],
    ['sepa_debit', stripeMethods.includes('sepa_debit')],
  ];
  return candidates.find(([, available]) => available)?.[0] ?? null;
}

router.post('/public/registrations/:token/checkout-session', async ({ req, params }) => {
  if (isOffline()) return OFFLINE_PAYMENT;
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  if (body.method !== 'auto' && !CHECKOUT_METHODS.includes(body.method)) return { status: 400, body: { error: CHECKOUT_METHOD_ERROR } };

  const registration = await getRegistrationByPaymentToken(params.token);
  if (!registration) return { status: 404, body: { error: 'Ungültiger Link.' } };
  if (new Date(registration.paymentTokenExpiresAt) < new Date()) {
    return { status: 410, body: { error: 'Dieser Zahlungslink ist abgelaufen.' } };
  }
  if (!(await getEvent(registration.eventId))?.payments_open) return { status: 409, body: { error: 'Zahlungen sind für dieses Event noch nicht freigegeben.' } };
  if (registration.conPayer) return { status: 409, body: { error: 'Als Con-Zahler bezahlst du vor Ort beim Check-In.' } };
  if (registration.amountDueCents == null) return { status: 400, body: { error: 'Für diese Anmeldung ist kein Betrag hinterlegt.' } };
  if (registration.paidAt) return { status: 409, body: { error: 'Bereits bezahlt.' } };

  const method = body.method === 'auto' ? await firstOnlineMethod() : body.method;
  if (!method) return { status: 409, body: { error: await noOnlinePaymentMessage() } };

  const resolvedBaseUrl = await baseUrl();
  const session = await createCheckoutSession({
    eventId: registration.eventId,
    userId: registration.userId,
    method,
    amountDueCents: registration.amountDueCents,
    successUrl: `${resolvedBaseUrl}/guest-payment.html?token=${params.token}&payment=success`,
    cancelUrl: `${resolvedBaseUrl}/guest-payment.html?token=${params.token}&payment=cancelled`,
  });
  if (!session) return { status: 502, body: { error: 'Zahlungen sind aktuell nicht konfiguriert.' } };
  return { status: 200, body: { url: session.url } };
});

// Participant tops up their own Tavernenkonto online. The webhook below tells
// these sessions apart from event-fee payments by the "tavern:<accountId>"
// client_reference_id.
const TAVERN_REFERENCE_PREFIX = 'tavern:';
const TAVERN_LEDGER_METHODS = { stripe_card: 'card', stripe_paypal: 'paypal', stripe_bank_transfer: 'bank_transfer' };
const TAVERN_TOPUP_MIN_CENTS = 500;
const TAVERN_TOPUP_MAX_CENTS = 20000;

router.post('/tavern/my-topup-session', requireAuth(async ({ req, user }) => {
  const settings = await getAppSettings();
  if (!settings.tavernEnabled) return { status: 404, body: { error: 'Das Tavernenkonto ist nicht aktiviert.' } };
  if (isOffline()) return OFFLINE_PAYMENT;
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  if (!CHECKOUT_METHODS.includes(body.method)) return { status: 400, body: { error: CHECKOUT_METHOD_ERROR } };
  // SumUp and direct PayPal book registration fees only; the tavern ledger knows just these Stripe methods.
  if (!TAVERN_STRIPE_METHODS.includes(body.method)) return { status: 400, body: { error: 'Das Tavernenkonto lässt sich nur per Karte, PayPal oder Banküberweisung (Stripe) aufladen.' } };
  if (!Number.isInteger(body.amountCents) || body.amountCents < TAVERN_TOPUP_MIN_CENTS || body.amountCents > TAVERN_TOPUP_MAX_CENTS) {
    return { status: 400, body: { error: 'Der Betrag muss zwischen 5 und 200 Euro liegen.' } };
  }
  const account = await findActiveAccountForUser(user.id);
  if (!account) return { status: 404, body: { error: 'Du hast für das aktuelle Event noch kein Tavernenkonto.' } };
  if (account.locked) return { status: 409, body: { error: 'Dein Tavernenkonto ist gesperrt.' } };

  const resolvedBaseUrl = await baseUrl();
  const session = await createCheckoutSession({
    eventId: account.eventId,
    userId: user.id,
    method: body.method,
    amountDueCents: body.amountCents,
    clientReferenceId: `${TAVERN_REFERENCE_PREFIX}${account.id}`,
    productLabel: 'Tavernenkonto-Aufladung',
    successUrl: `${resolvedBaseUrl}/account.html?tavern=success#dashboard`,
    cancelUrl: `${resolvedBaseUrl}/account.html?tavern=cancelled#dashboard`,
  });
  if (!session) return { status: 502, body: { error: 'Zahlungen sind aktuell nicht konfiguriert.' } };
  return { status: 200, body: { url: session.url } };
}));

router.post('/events/:eventId/registrations/:userId/transfer-notice', requireAuth(async ({ params, user }) => {
  if (params.userId !== user.id && !(await canRegisterFor(params.userId, user.id))) {
    return { status: 403, body: { error: 'forbidden' } };
  }
  if (!(await getEvent(params.eventId))?.payments_open) return { status: 409, body: { error: 'Zahlungen sind für dieses Event noch nicht freigegeben.' } };
  const notifiedAt = await markTransferNotified(params.eventId, params.userId, user.id);
  if (!notifiedAt) return { status: 409, body: { error: 'Für diese Anmeldung ist keine offene Zahlung hinterlegt.' } };
  return { status: 200, body: { transferNotifiedAt: notifiedAt } };
}));

// Group payment: a manager pays for several people with one transfer. "Payable" = what canRegisterFor
// allows (managed persons, and people in sub-groups -- same rule as isGroupAncestorOf) with an open amount.
async function listPayablePersons(eventId, callerId) {
  if (!(await getEvent(eventId))?.payments_open) return [];
  const { rows } = await query(
    `SELECT u.id, u.first_name, u.last_name, u.nickname, r.amount_due_cents, r.transfer_notified_at
     FROM users u JOIN registrations r ON r.user_id = u.id AND r.event_id = $1
     WHERE u.id <> $2
       AND (u.managed_by_user_id = $2
            OR COALESCE(u.managed_by_user_id, u.id) IN (SELECT id FROM users WHERE group_parent_id = $2))
       AND r.amount_due_cents > 0 AND r.paid_at IS NULL AND NOT r.con_payer
     ORDER BY u.first_name, u.last_name`,
    [eventId, callerId]
  );
  return rows.map((r) => ({
    userId: r.id,
    name: displayName({ firstName: r.first_name, lastName: r.last_name, nickname: r.nickname }),
    firstName: r.first_name || r.nickname || '',
    amountDueCents: r.amount_due_cents,
    transferNotifiedAt: r.transfer_notified_at,
  }));
}

// Validates { userIds } and resolves it to payable persons, or returns { error: response }.
async function resolveGroupSelection(req, eventId, user) {
  const body = await readJsonBody(req);
  if (body === null) return { error: { status: 400, body: { error: 'invalid JSON' } } };
  const ids = body.userIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) {
    return { error: { status: 400, body: { error: 'userIds must be a list of 1 to 100 user ids' } } };
  }
  const unique = [...new Set(ids)];
  for (const id of unique) {
    if (!(await canRegisterFor(id, user.id))) return { error: { status: 403, body: { error: 'forbidden' } } };
  }
  const payable = new Map((await listPayablePersons(eventId, user.id)).map((p) => [p.userId, p]));
  const persons = unique.map((id) => payable.get(id));
  if (persons.some((p) => !p)) return { error: { status: 409, body: { error: 'Für mindestens eine Person ist keine offene Zahlung möglich.' } } };
  return { persons, body };
}

// The group-transfer text; also the description of an online group payment at the provider.
async function groupReference(eventId, payerId, persons) {
  const event = await getEvent(eventId);
  const { rows } = await query('SELECT first_name, last_name, group_name FROM users WHERE id = $1', [payerId]);
  return buildGroupPaymentReference(eventId, payerId, {
    code: event.code, eventName: event.name,
    payerFirstName: rows[0]?.first_name, payerLastName: rows[0]?.last_name, groupName: rows[0]?.group_name,
    personNames: persons.map((p) => p.firstName), template: await getBankGroupReferenceTemplate(),
  });
}

const sumCents = (persons) => persons.reduce((sum, p) => sum + p.amountDueCents, 0);

router.get('/events/:eventId/group-payment', requireAuth(async ({ params, user }) => {
  const payable = (await listPayablePersons(params.eventId, user.id)).map(({ firstName, ...p }) => p);
  return { status: 200, body: { payable } };
}));

router.post('/events/:eventId/group-payment/bank', requireAuth(async ({ req, params, user }) => {
  const { error, persons } = await resolveGroupSelection(req, params.eventId, user);
  if (error) return error;
  const bank = await getBankInfo();
  if (!bank.bankIban) return { status: 409, body: { error: 'Es ist keine Banküberweisung eingerichtet. Bitte melde dich bei der Orga.' } };
  const reference = await groupReference(params.eventId, user.id, persons);
  return {
    status: 200,
    body: {
      totalCents: sumCents(persons),
      persons: persons.map(({ userId, name, amountDueCents }) => ({ userId, name, amountDueCents })),
      bank: { iban: bank.bankIban, bic: bank.bankBic, accountHolder: bank.bankAccountHolder, qrEnabled: bank.bankQrEnabled, reference },
    },
  };
}));

router.post('/events/:eventId/group-payment/summary', requireAuth(async ({ req, params, user }) => {
  const { error, persons } = await resolveGroupSelection(req, params.eventId, user);
  if (error) return error;
  return { status: 200, body: { totalCents: sumCents(persons), persons: persons.map(({ userId, name, amountDueCents }) => ({ userId, name, amountDueCents })) } };
}));

// One online payment for several people. The provider only sees "G:<id>"; the webhook books each person.

router.post('/events/:eventId/group-payment/checkout-session', requireAuth(async ({ req, params, user }) => {
  if (isOffline()) return OFFLINE_PAYMENT;
  const { error, persons, body } = await resolveGroupSelection(req, params.eventId, user);
  if (error) return error;
  if (body.method !== 'auto' && !CHECKOUT_METHODS.includes(body.method)) return { status: 400, body: { error: CHECKOUT_METHOD_ERROR } };
  const method = body.method === 'auto' ? await firstOnlineMethod() : body.method;
  if (!method) return { status: 409, body: { error: await noOnlinePaymentMessage() } };
  const groupPaymentId = await createGroupPayment(params.eventId, user.id, persons.map((p) => p.userId));
  const resolvedBaseUrl = await baseUrl();
  const session = await createCheckoutSession({
    eventId: params.eventId,
    userId: user.id,
    method,
    amountDueCents: sumCents(persons),
    clientReferenceId: `${GROUP_REFERENCE_PREFIX}${groupPaymentId}`,
    productLabel: `Teilnahmegebühren (${persons.length} Personen)`,
    description: await groupReference(params.eventId, user.id, persons),
    successUrl: `${resolvedBaseUrl}/account.html?payment=success#gruppe`,
    cancelUrl: `${resolvedBaseUrl}/account.html?payment=cancelled#gruppe`,
  });
  if (!session) return { status: 502, body: { error: 'Zahlungen sind aktuell nicht konfiguriert.' } };
  return { status: 200, body: { url: session.url } };
}));

// PayPal's own buttons for a group payment; capture/booking goes through /paypal/capture like a single order.
router.post('/events/:eventId/group-payment/paypal-order', requireAuth(async ({ req, params, user }) => {
  if (isOffline()) return OFFLINE_PAYMENT;
  const { error, persons } = await resolveGroupSelection(req, params.eventId, user);
  if (error) return error;
  const config = await getPaypalConfig();
  const { paypalButtonsEnabled } = await getPaymentSettings();
  if (!config?.enabled || !paypalButtonsEnabled) return { status: 409, body: { error: 'PayPal-Buttons sind nicht eingeschaltet.' } };
  const groupPaymentId = await createGroupPayment(params.eventId, user.id, persons.map((p) => p.userId));
  const totalCents = sumCents(persons);
  const { orderId } = await createPaypalOrder(config, {
    reference: `${GROUP_REFERENCE_PREFIX}${groupPaymentId}`, amountCents: totalCents,
    description: await groupReference(params.eventId, user.id, persons),
    requestId: crypto.randomUUID(), sdk: true,
  });
  const base = await baseUrl();
  await query(
    'INSERT INTO paypal_orders (order_id, event_id, user_id, group_payment_id, amount_cents, success_url, cancel_url) VALUES ($1, $2, NULL, $3, $4, $5, $6)',
    [orderId, params.eventId, groupPaymentId, totalCents, `${base}/account.html?payment=success#gruppe`, `${base}/account.html?payment=cancelled#gruppe`]
  );
  return { status: 200, body: { orderId } };
}));

router.post('/events/:eventId/group-payment/transfer-notice', requireAuth(async ({ req, params, user }) => {
  const { error, persons } = await resolveGroupSelection(req, params.eventId, user);
  if (error) return error;
  let notified = 0;
  for (const p of persons) {
    if (await markTransferNotified(params.eventId, p.userId, user.id)) notified++;
  }
  await rememberGroupTransfer(params.eventId, user.id, persons, await groupReference(params.eventId, user.id, persons));
  return { status: 200, body: { notified } };
}));

// PayPal (direct, without Stripe). The payer approves on PayPal and comes back to
// /paypal/return, where the order is captured and booked. Everything that matters
// (amount, who, which event) comes from our own paypal_orders row and PayPal's answer,
// never from the browser: the only input is the order id, which PayPal made up.
async function createPaypalSession({ eventId, userId, amountDueCents, successUrl, cancelUrl, productLabel, description, clientReferenceId }) {
  const config = await getPaypalConfig();
  if (!config?.enabled) return null;
  const event = await getEvent(eventId);
  const base = await baseUrl();
  const { orderId, approveUrl } = await createPaypalOrder(config, {
    reference: clientReferenceId,
    amountCents: amountDueCents,
    description: description ?? await paymentDescription(eventId, userId, productLabel),
    returnUrl: `${base}/paypal/return`,
    cancelUrl: `${base}/paypal/cancel`,
    requestId: crypto.randomUUID(),
  });
  const groupPaymentId = clientReferenceId.startsWith(GROUP_REFERENCE_PREFIX) ? clientReferenceId.slice(GROUP_REFERENCE_PREFIX.length) : null;
  await query(
    'INSERT INTO paypal_orders (order_id, event_id, user_id, group_payment_id, amount_cents, success_url, cancel_url) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [orderId, eventId, groupPaymentId ? null : userId, groupPaymentId, amountDueCents, successUrl, cancelUrl]
  );
  return { url: approveUrl };
}

const redirectTo = (location) => ({ status: 302, headers: { Location: location }, body: {} });

async function findPaypalOrder(req) {
  const orderId = new URL(req.url, 'http://localhost').searchParams.get('token');
  if (!isPaypalOrderId(orderId)) return null;
  const { rows } = await query(
    'SELECT order_id, event_id, user_id, group_payment_id, success_url, cancel_url, captured_at FROM paypal_orders WHERE order_id = $1',
    [orderId]
  );
  return rows[0] ?? null;
}

// PayPal's reason codes for a failed capture, in words a participant can act on.
const PAYPAL_ISSUE_MESSAGES = {
  INSTRUMENT_DECLINED: 'Die Zahlungsart wurde abgelehnt. Bitte versuche es mit einer anderen Karte oder einem anderen Weg.',
  PAYER_ACTION_REQUIRED: 'PayPal braucht noch eine Bestätigung von dir (z. B. 3-D-Secure). Bitte versuche es erneut.',
  ORDER_NOT_APPROVED: 'Die Zahlung wurde bei PayPal nicht freigegeben.',
  TRANSACTION_REFUSED: 'PayPal hat die Zahlung abgelehnt.',
  PAYER_CANNOT_PAY: 'Mit diesem Konto kann nicht bezahlt werden.',
};

// Captures an approved order and books it. Returns { booked, issues }: `issues` are PayPal's codes when it refused.
async function bookPaypalOrder(order) {
  if (order.captured_at) return { booked: true };
  try {
    const config = await getPaypalConfig();
    if (!config) return { booked: false };
    const capture = completedCapture(await capturePaypalOrder(config, order.order_id));
    if (order.group_payment_id) {
      const ok = capture && capture.customId === `${GROUP_REFERENCE_PREFIX}${order.group_payment_id}` && await recordGroupPayment({
        groupPaymentId: order.group_payment_id, method: 'paypal', provider: 'paypal',
        paidCents: capture.amountCents, providerReference: `paypal:${capture.id}`,
      });
      if (!ok) {
        logger.error('paypal group payment not booked (not completed, wrong reference or amount below due)', { orderId: order.order_id, captured: capture?.amountCents });
        return { booked: false };
      }
      await query('UPDATE paypal_orders SET captured_at = now() WHERE order_id = $1', [order.order_id]);
      return { booked: true };
    }
    const { rows } = await query('SELECT amount_due_cents FROM registrations WHERE event_id = $1 AND user_id = $2', [order.event_id, order.user_id]);
    const due = rows[0]?.amount_due_cents;
    // Only a completed capture for this very registration that covers the open amount counts.
    if (!capture || capture.customId !== `${order.event_id}:${order.user_id}` || due == null || capture.amountCents < due) {
      logger.error('paypal payment not booked (not completed, wrong reference or amount below due)', { orderId: order.order_id, due, captured: capture?.amountCents });
      return { booked: false };
    }
    await recordSuccessfulStripePayment({
      eventId: order.event_id, userId: order.user_id, method: 'paypal', provider: 'paypal',
      amountCents: capture.amountCents, providerReference: `paypal:${capture.id}`,
    });
    await query('UPDATE paypal_orders SET captured_at = now() WHERE order_id = $1', [order.order_id]);
    return { booked: true };
  } catch (err) {
    logger.error('paypal booking failed', { error: err.message, status: err.status, issues: err.issues, orderId: order.order_id });
    return { booked: false, issues: err.issues ?? [] };
  }
}

router.get('/paypal/return', async ({ req }) => {
  const order = await findPaypalOrder(req);
  if (!order) return redirectTo(`${await baseUrl()}/account.html#anmelden`);
  return redirectTo((await bookPaypalOrder(order)).booked ? order.success_url : order.cancel_url);
});

// PayPal's own buttons (their script in the browser): the browser only ever asks for "an order for this
// registration" and later says "this order was approved". Amount, owner and booking stay on our side.
async function createPaypalButtonsOrder(eventId, userId) {
  if (isOffline()) return { status: OFFLINE_PAYMENT.status, error: OFFLINE_PAYMENT.body.error };
  const config = await getPaypalConfig();
  const { paypalButtonsEnabled } = await getPaymentSettings();
  if (!config?.enabled || !paypalButtonsEnabled) return { status: 409, error: 'PayPal-Buttons sind nicht eingeschaltet.' };
  const event = await getEvent(eventId);
  if (!event?.payments_open) return { status: 409, error: 'Zahlungen sind für dieses Event noch nicht freigegeben.' };
  const { rows } = await query('SELECT amount_due_cents, paid_at, con_payer FROM registrations WHERE event_id = $1 AND user_id = $2', [eventId, userId]);
  if (rows.length === 0) return { status: 404, error: 'registration not found' };
  if (rows[0].con_payer) return { status: 409, error: 'Als Con-Zahler bezahlst du vor Ort beim Check-In.' };
  if (rows[0].amount_due_cents == null || rows[0].amount_due_cents <= 0) return { status: 400, error: 'Für diese Anmeldung ist kein Betrag hinterlegt.' };
  if (rows[0].paid_at) return { status: 409, error: 'Bereits bezahlt.' };
  const { orderId } = await createPaypalOrder(config, {
    reference: `${eventId}:${userId}`,
    amountCents: rows[0].amount_due_cents,
    description: await paymentDescription(eventId, userId),
    requestId: crypto.randomUUID(),
    sdk: true,
  });
  const base = await baseUrl();
  await query(
    'INSERT INTO paypal_orders (order_id, event_id, user_id, amount_cents, success_url, cancel_url) VALUES ($1, $2, $3, $4, $5, $6)',
    [orderId, eventId, userId, rows[0].amount_due_cents, `${base}/account.html?payment=success#anmelden`, `${base}/account.html?payment=cancelled#anmelden`]
  );
  return { orderId };
}

router.post('/events/:eventId/registrations/:userId/paypal-order', requireAuth(async ({ params, user }) => {
  if (params.userId !== user.id && !(await canRegisterFor(params.userId, user.id))) return { status: 403, body: { error: 'forbidden' } };
  const result = await createPaypalButtonsOrder(params.eventId, params.userId);
  return result.orderId ? { status: 200, body: { orderId: result.orderId } } : { status: result.status, body: { error: result.error } };
}));

router.post('/paypal/capture', async ({ req }) => {
  const body = await readJsonBody(req);
  if (body === null || !isPaypalOrderId(body.orderId)) return { status: 400, body: { error: 'invalid order' } };
  const { rows } = await query('SELECT order_id, event_id, user_id, group_payment_id, success_url, cancel_url, captured_at FROM paypal_orders WHERE order_id = $1', [body.orderId]);
  if (rows.length === 0) return { status: 404, body: { error: 'order not found' } };
  const { booked, issues = [] } = await bookPaypalOrder(rows[0]);
  if (booked) return { status: 200, body: { booked: true } };
  const known = issues.map((code) => PAYPAL_ISSUE_MESSAGES[code]).find(Boolean);
  return { status: 409, body: { error: known ?? 'Die Zahlung konnte nicht verbucht werden. Falls bei PayPal Geld abgebucht wurde, melde dich bei der Orga.', issues } };
});

router.get('/paypal/cancel', async ({ req }) => {
  const order = await findPaypalOrder(req);
  return redirectTo(order?.cancel_url ?? `${await baseUrl()}/account.html#anmelden`);
});

// Staff with the member list or the check-in: undo "Ich habe überwiesen" when no money arrived.
router.delete('/events/:eventId/registrations/:userId/transfer-notice', requireAuth(requireAnyMenu('mitglieder', 'checkin')(async ({ params, user }) => {
  if (!(await clearTransferNotified(params.eventId, params.userId, user.id))) return { status: 404, body: { error: 'Keine gemeldete Überweisung.' } };
  return { status: 200, body: { cleared: true } };
})));

// Dashboard reminder: reported transfers that are still unbooked after three days.
router.get('/payments/overdue-transfers', requireAuth(requireMenu('mitglieder')(async () => {
  return { status: 200, body: await listOverdueTransfers(3) };
})));

// What the payment is called at the provider: the same text as the bank-transfer reference
// ("P17/2027 Anna-Muster"), so a payment can be matched to a person at a glance.
async function paymentDescription(eventId, userId, productLabel = 'Teilnahmegebühr') {
  const event = await getEvent(eventId);
  if (productLabel !== 'Teilnahmegebühr') return `${productLabel} – ${event?.name ?? 'Event'}`;
  const { rows } = await query('SELECT first_name, last_name FROM users WHERE id = $1', [userId]);
  return buildPaymentReference(eventId, userId, { code: event?.code, firstName: rows[0]?.first_name, lastName: rows[0]?.last_name });
}

// SumUp hosted checkout. The returned object only needs `.url`, like a Stripe session.
async function createSumupSession({ eventId, userId, amountDueCents, successUrl, productLabel, description, clientReferenceId }) {
  const config = await getSumupConfig();
  if (!config?.enabled) return null;
  const event = await getEvent(eventId);
  // Unique per attempt; the webhook reads eventId/userId (or the group payment) back from it.
  const reference = `${clientReferenceId}:${crypto.randomBytes(4).toString('hex')}`;
  const checkout = await createSumupCheckout(config, {
    reference,
    amountCents: amountDueCents,
    description: description ?? await paymentDescription(eventId, userId, productLabel),
    returnUrl: `${await baseUrl()}/webhooks/sumup/${config.webhookSecret}`,
    redirectUrl: successUrl,
  });
  return { url: checkout.hosted_checkout_url };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function secretsMatch(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Called by SumUp after a checkout changed. Two independent checks keep it safe:
// the secret in the URL, and -- more importantly -- the payment is only booked
// after re-reading the checkout from SumUp's API with our own key, so a forged
// call can at most make us look something up.
router.post('/webhooks/sumup/:secret', async ({ req, params }) => {
  const config = await getSumupConfig();
  // Same answer for "not configured" and "wrong secret": nothing to probe.
  if (!config || !secretsMatch(params.secret, config.webhookSecret)) return { status: 404, body: { error: 'not found' } };
  const body = await readJsonBody(req);
  const checkoutId = body?.id;
  let checkout;
  try {
    checkout = await getSumupCheckout(config, checkoutId);
  } catch (err) {
    logger.error('sumup webhook: could not read checkout', { error: err.message });
    return { status: 502, body: { error: 'checkout lookup failed' } };
  }
  if (checkout.status !== 'PAID' || checkout.merchant_code !== config.merchantCode || checkout.currency !== 'EUR') {
    return { status: 200, body: { received: true } };
  }
  const sumupReference = String(checkout.checkout_reference ?? '');
  if (sumupReference.startsWith(GROUP_REFERENCE_PREFIX)) {
    const groupPaymentId = sumupReference.split(':')[1];
    if (!UUID.test(groupPaymentId ?? '')) return { status: 200, body: { received: true } };
    try {
      await recordGroupPayment({ groupPaymentId, method: 'sumup', provider: 'sumup', paidCents: Math.round(Number(checkout.amount) * 100), providerReference: `sumup:${checkout.id}` });
    } catch (err) {
      logger.error('failed to record sumup group payment', { error: err.message, groupPaymentId, checkoutId });
    }
    return { status: 200, body: { received: true } };
  }
  const [eventId, payerId] = sumupReference.split(':');
  if (!UUID.test(eventId ?? '') || !UUID.test(payerId ?? '')) return { status: 200, body: { received: true } };
  const paidCents = Math.round(Number(checkout.amount) * 100);
  let userId = payerId;
  try {
    userId = await ticketHolder(eventId, payerId);
    const { rows } = await query('SELECT amount_due_cents FROM registrations WHERE event_id = $1 AND user_id = $2', [eventId, userId]);
    // Only a payment that covers the open amount ends the open balance.
    if (rows.length === 0 || rows[0].amount_due_cents == null || paidCents < rows[0].amount_due_cents) {
      logger.error('sumup payment not booked (amount below due or no registration)', { checkoutId, eventId, userId, paidCents });
      return { status: 200, body: { received: true } };
    }
    await recordSuccessfulStripePayment({
      eventId, userId, method: 'sumup', provider: 'sumup',
      amountCents: paidCents, providerReference: `sumup:${checkout.id}`,
    });
  } catch (err) {
    logger.error('failed to record sumup payment', { error: err.message, eventId, userId, checkoutId });
  }
  return { status: 200, body: { received: true } };
});

router.post('/webhooks/stripe', async ({ req }) => {
  const rawBody = await readRawBody(req);
  if (rawBody === null) return { status: 400, body: { error: 'invalid body' } };

  const { stripeWebhookSecret } = await getPaymentSettingsForUse();
  const stripe = await getStripeClient();
  if (!stripe || !stripeWebhookSecret) return { status: 503, body: { error: 'Stripe ist nicht konfiguriert.' } };

  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, req.headers['stripe-signature'], stripeWebhookSecret);
  } catch (err) {
    logger.error('stripe webhook signature verification failed', { error: err.message });
    return { status: 400, body: { error: 'invalid signature' } };
  }

  const session = event.data.object;
  const isPaidNow = event.type === 'checkout.session.completed' && session.payment_status === 'paid';
  if (isPaidNow || event.type === 'checkout.session.async_payment_succeeded') {
    const reference = session.client_reference_id || '';
    const [eventId, payerId] = reference.split(':');
    if (reference.startsWith(TAVERN_REFERENCE_PREFIX)) {
      try {
        await topUpFromStripe(reference.slice(TAVERN_REFERENCE_PREFIX.length), {
          amountCents: session.amount_total,
          method: TAVERN_LEDGER_METHODS[stripeMethodForSession(session)],
          providerReference: session.id,
        });
      } catch (err) {
        logger.error('failed to book tavern top-up', { error: err.message, reference, sessionId: session.id });
      }
    } else if (reference.startsWith(GROUP_REFERENCE_PREFIX)) {
      const groupPaymentId = reference.slice(GROUP_REFERENCE_PREFIX.length);
      try {
        if (!UUID.test(groupPaymentId) || session.currency !== 'eur') {
          logger.error('stripe group payment not booked (bad reference or currency)', { reference, sessionId: session.id });
        } else {
          await recordGroupPayment({
            groupPaymentId, method: stripeMethodForSession(session), provider: 'stripe',
            paidCents: session.amount_total, providerReference: session.id, stripePaymentIntentId: session.payment_intent,
          });
        }
      } catch (err) {
        logger.error('failed to record stripe group payment', { error: err.message, groupPaymentId, sessionId: session.id });
      }
    } else if (eventId && payerId) {
      let userId = payerId;
      try {
        userId = await ticketHolder(eventId, payerId);
        // The session was priced when it was created; the amount due may have grown since (extras booked later).
        const { rows: dueRows } = await query('SELECT amount_due_cents FROM registrations WHERE event_id = $1 AND user_id = $2', [eventId, userId]);
        const due = dueRows[0]?.amount_due_cents;
        if (due == null || session.currency !== 'eur' || session.amount_total < due) {
          logger.error('stripe payment not booked (amount below due, wrong currency or no registration)', { eventId, userId, sessionId: session.id, paid: session.amount_total, due });
          return { status: 200, body: { received: true } };
        }
        await recordSuccessfulStripePayment({
          eventId, userId,
          method: stripeMethodForSession(session),
          amountCents: session.amount_total,
          providerReference: session.id,
          stripePaymentIntentId: session.payment_intent,
        });
      } catch (err) {
        // Always 200 back to Stripe even on our own failure to process
        // (e.g. the registration was deleted in the meantime) -- a non-2xx
        // here makes Stripe retry the same event indefinitely.
        logger.error('failed to record stripe payment', { error: err.message, eventId, userId, sessionId: session.id });
      }
    }
  }

  return { status: 200, body: { received: true } };
});

router.patch('/events/:eventId/registrations/:userId/payment', requireAuth(requireMenu('checkin')(async ({ req, params, user }) => {
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  try {
    if (body.amountDueCents !== undefined) {
      if (body.amountDueCents !== null && (!Number.isInteger(body.amountDueCents) || body.amountDueCents < 0)) {
        return { status: 400, body: { error: 'amountDueCents must be a non-negative integer or null' } };
      }
      const registration = await setAmountDue(params.eventId, params.userId, body.amountDueCents);
      return { status: 200, body: registration };
    }
    if (body.discountCents !== undefined) {
      if (!Number.isInteger(body.discountCents) || body.discountCents < 0) {
        return { status: 400, body: { error: 'discountCents must be a non-negative integer' } };
      }
      const registration = await setDiscount(params.eventId, params.userId, body.discountCents);
      return { status: 200, body: registration };
    }
    if (body.markPaid === true) {
      const registration = await markPaidManually(params.eventId, params.userId, user.id);
      return { status: 200, body: registration };
    }
    if (body.markPaid === false) {
      const registration = await markUnpaid(params.eventId, params.userId);
      return { status: 200, body: registration };
    }
    return { status: 400, body: { error: 'expected amountDueCents, discountCents, or markPaid' } };
  } catch (err) {
    if (err.code === 'REGISTRATION_NOT_FOUND') return { status: 404, body: { error: 'registration not found' } };
    if (err.code === 'NO_AMOUNT_DUE') return { status: 409, body: { error: err.message } };
    throw err;
  }
})));

// A bank-transfer payment is refunded outside this system (staff already
// sent the money back manually) -- this just books it. A Stripe payment
// actually calls Stripe first, and only books it once that succeeds. Full
// or partial: `amountCents` defaults to the payment's own full amount.
router.post('/events/:eventId/registrations/:userId/refund', requireAuth(requireMenu('checkin')(async ({ req, params }) => {
  const body = (await readJsonBody(req)) ?? {};
  if (body.amountCents !== undefined && (!Number.isInteger(body.amountCents) || body.amountCents <= 0)) {
    return { status: 400, body: { error: 'amountCents must be a positive integer' } };
  }

  const { rows } = await query(
    `SELECT p.amount_cents, p.method, p.stripe_payment_intent_id,
            COALESCE(p.paid_by_user_id, p.user_id) <> COALESCE(r.refund_user_id, r.user_id) AS other_recipient,
            u.first_name, u.last_name, u.nickname
     FROM payments p JOIN registrations r ON r.user_id = p.user_id AND r.event_id = p.event_id
     JOIN users u ON u.id = COALESCE(r.refund_user_id, r.user_id)
     WHERE p.event_id = $1 AND p.user_id = $2 AND p.refunded_at IS NULL
     ORDER BY p.created_at DESC LIMIT 1`,
    [params.eventId, params.userId]
  );
  if (rows.length === 0) return { status: 404, body: { error: 'Keine (nicht bereits erstattete) Zahlung gefunden.' } };
  const payment = rows[0];
  const amountCents = body.amountCents ?? payment.amount_cents;
  if (amountCents > payment.amount_cents) {
    return { status: 400, body: { error: 'amountCents darf den bezahlten Betrag nicht übersteigen.' } };
  }

  // After a Ticketweitergabe the refund may be promised to someone other than the payer. Stripe can only pay back
  // to the original means of payment, so staff send the money themselves and `manual` just books it.
  const manual = payment.other_recipient && body.manual === true;
  if (payment.other_recipient && !manual && payment.method.startsWith('stripe_')) {
    const name = displayName({ firstName: payment.first_name, lastName: payment.last_name, nickname: payment.nickname });
    return { status: 409, body: { code: 'REFUND_RECIPIENT', error: `Laut Ticketweitergabe geht die Erstattung an ${name}. Über Stripe ginge das Geld aber an die Person zurück, die ursprünglich bezahlt hat. Bitte überweise den Betrag selbst an ${name}.` } };
  }

  if (!manual && payment.method === 'stripe_bank_transfer') {
    return { status: 409, body: { error: 'Stripe-Banküberweisungen bitte im Stripe-Dashboard erstatten (Kundenguthaben/Banküberweisung), das lässt sich hier nicht automatisch abbilden.' } };
  }

  let stripeRefundId = null;
  if (!manual && ['stripe_card', 'stripe_paypal', 'stripe_klarna', 'stripe_sepa_debit'].includes(payment.method)) {
    if (!payment.stripe_payment_intent_id) {
      return {
        status: 409,
        body: { error: 'Diese Zahlung hat keine Stripe-Zahlungsreferenz (z.B. vor dieser Funktion erfasst) und kann hier nicht automatisch erstattet werden. Bitte im Stripe-Dashboard erstatten.' },
      };
    }
    const stripe = await getStripeClient();
    if (!stripe) return { status: 502, body: { error: 'Zahlungen sind aktuell nicht konfiguriert.' } };
    const refund = await stripe.refunds.create({ payment_intent: payment.stripe_payment_intent_id, amount: amountCents });
    stripeRefundId = refund.id;
  }

  try {
    const result = await refundPayment(params.eventId, params.userId, amountCents, { stripeRefundId });
    return { status: 200, body: result };
  } catch (err) {
    if (err.code === 'ALREADY_REFUNDED') return { status: 409, body: { error: err.message } };
    throw err;
  }
})));

const GUEST_PAYMENT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

router.post('/events/:eventId/payment-reminders', requireAuth(requireMenu('checkin')(async ({ params }) => {
  const event = await getEvent(params.eventId);
  if (!event) return { status: 404, body: { error: 'event not found' } };

  const unpaid = await listUnpaidRegistrationsForEvent(params.eventId);
  const { transporter, from } = await getTransporterAndFrom();
  const resolvedBaseUrl = await baseUrl();
  let sent = 0;
  for (const reg of unpaid) {
    let payUrl = `${resolvedBaseUrl}/account.html?payment=reminder#anmelden`;
    if (reg.isGuest) {
      let token = reg.paymentToken;
      if (!token || new Date(reg.paymentTokenExpiresAt) < new Date()) {
        ({ token } = await setGuestPaymentToken(params.eventId, reg.userId, GUEST_PAYMENT_TOKEN_TTL_MS));
      }
      payUrl = `${resolvedBaseUrl}/guest-payment.html?token=${token}`;
    }
    try {
      await sendPaymentReminderEmail(reg.email, { eventName: event.name, amountDueCents: reg.amountDueCents, payUrl, userId: reg.userId }, { transporter, from });
      sent++;
    } catch (err) {
      logger.error('failed to send payment reminder', { error: err.message, eventId: params.eventId, userId: reg.userId });
    }
  }
  return { status: 200, body: { sent, total: unpaid.length } };
})));
