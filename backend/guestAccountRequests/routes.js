import { router } from '../routes.js';
import { readJsonBody } from '../httpBody.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { isOffline } from '../appMode.js';
import { getMember } from '../members/repository.js';
import { getRegistrationByPaymentToken } from '../payments/repository.js';
import { logAudit } from '../audit/repository.js';
import { createAccountRequest, getOpenAccountRequest } from './repository.js';
import { createGuestConversion } from './conversion.js';

const ACCOUNT_REQUEST_RATE_LIMIT = { keyPrefix: 'guest-account-request', maxAttempts: 5, windowMs: 15 * 60 * 1000 };
const MAX_CONTACT_LENGTH = 300;

// The ticket link (payment token) proves who the guest is, like the other
// /public/registrations/:token routes (backend/payments/routes.js).
async function guestFromToken(token) {
  const registration = await getRegistrationByPaymentToken(token);
  if (!registration) return { error: { status: 404, body: { error: 'Ungültiger Link.' } } };
  if (new Date(registration.paymentTokenExpiresAt) < new Date()) {
    return { error: { status: 410, body: { error: 'Dieser Link ist abgelaufen.' } } };
  }
  const member = await getMember(registration.userId);
  if (!member || member.status !== 'active') return { error: { status: 404, body: { error: 'Ungültiger Link.' } } };
  return { member };
}

// What the ticket page shows in its "Konto anlegen" box. Not a guest any more = no box.
router.get('/public/registrations/:token/account-request', async ({ params }) => {
  const { member, error } = await guestFromToken(params.token);
  if (error) return error;
  if (!member.isGuest) return { status: 200, body: { isGuest: false } };
  const open = await getOpenAccountRequest(member.id);
  return {
    status: 200,
    body: {
      isGuest: true,
      hasEmail: Boolean(member.email),
      openRequest: open ? { method: open.method, createdAt: open.createdAt } : null,
    },
  };
});

// "Ich möchte ein Konto": either the conversion link by mail right away, or
// the Orga gets in touch via the given contact. Both only with consent to the
// privacy policy, which is stored with the request.
router.post('/public/registrations/:token/account-request', rateLimit(ACCOUNT_REQUEST_RATE_LIMIT)(async ({ req, params }) => {
  if (isOffline()) return { status: 409, body: { error: 'In der Offline-Version nicht möglich. Bitte wende dich vor Ort an die Orga.' } };
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  const { member, error } = await guestFromToken(params.token);
  if (error) return error;
  if (!member.isGuest) return { status: 409, body: { error: 'Zu dieser Anmeldung gibt es bereits ein Konto.' } };
  if (body.privacyAccepted !== true) {
    return { status: 400, body: { error: 'Bitte stimme der Datenschutzerklärung zu.' } };
  }

  if (body.method === 'email') {
    if (!member.email) return { status: 400, body: { error: 'Zu deiner Anmeldung ist keine E-Mail-Adresse hinterlegt. Bitte wähle „Die Orga soll mich kontaktieren“.' } };
    const { emailSent } = await createGuestConversion(member, { invitedBy: member.id });
    // Mail failed: the request stays open, so the Orga sees it in the member list.
    await createAccountRequest({ userId: member.id, method: 'email', handled: emailSent === true });
    await logAudit({ actorId: member.id, action: 'user.account_requested', subjectUserId: member.id, details: { method: 'email', emailed: emailSent === true } });
    return { status: 201, body: { method: 'email', emailSent: emailSent === true } };
  }

  if (body.method === 'contact') {
    const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
    if (!contact) return { status: 400, body: { error: 'Bitte gib an, wie die Orga dich erreichen kann.' } };
    if (contact.length > MAX_CONTACT_LENGTH) return { status: 400, body: { error: `Bitte höchstens ${MAX_CONTACT_LENGTH} Zeichen.` } };
    await createAccountRequest({ userId: member.id, method: 'contact', contact });
    await logAudit({ actorId: member.id, action: 'user.account_requested', subjectUserId: member.id, details: { method: 'contact' } });
    return { status: 201, body: { method: 'contact' } };
  }

  return { status: 400, body: { error: 'Unbekannte Auswahl.' } };
}));
