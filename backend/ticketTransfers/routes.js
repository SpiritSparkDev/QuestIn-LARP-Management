import { router } from '../routes.js';
import { requireAuth } from '../middleware/authenticate.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { readJsonBody } from '../httpBody.js';
import { getOpenTransfer, createTransfer, revokeTransfer, previewTransfer, redeemTransfer } from './repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RATE_LIMIT = { keyPrefix: 'ticket-transfer', maxAttempts: 30, windowMs: 15 * 60 * 1000 };
const STATUS = { NOT_FOUND: 404, WAIVER_REQUIRED: 400, INVALID: 400 };

const withErrors = (handler) => async (ctx) => {
  try {
    return await handler(ctx);
  } catch (err) {
    if (err.isTransferError) return { status: STATUS[err.code] ?? 409, body: { error: err.message, code: err.code } };
    throw err;
  }
};
const forEvent = (handler) => requireAuth(withErrors(async (ctx) => (
  UUID_RE.test(ctx.params.id) ? handler(ctx) : { status: 404, body: { error: 'event not found' } })));

// The giver's side: only ever the caller's own ticket.
router.get('/events/:id/ticket-transfer', forEvent(async ({ params, user }) => (
  { status: 200, body: { transfer: await getOpenTransfer(params.id, user.id) } })));
router.post('/events/:id/ticket-transfer', forEvent(async ({ req, params, user }) => {
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  return { status: 201, body: { transfer: await createTransfer(params.id, user.id, body.refundTo) } };
}));
router.delete('/events/:id/ticket-transfer', forEvent(async ({ params, user }) => (
  { status: 200, body: { revoked: await revokeTransfer(params.id, user.id) } })));

// The receiver's side. The code travels in the body, so it does not end up in access logs.
router.post('/ticket-transfers/preview', rateLimit(CODE_RATE_LIMIT)(requireAuth(withErrors(async ({ req, user }) => {
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  return { status: 200, body: await previewTransfer(body.code, user.id) };
}))));
router.post('/ticket-transfers/redeem', rateLimit(CODE_RATE_LIMIT)(requireAuth(withErrors(async ({ req, user }) => {
  const body = await readJsonBody(req);
  if (body === null) return { status: 400, body: { error: 'invalid JSON' } };
  return { status: 200, body: await redeemTransfer(body.code, user.id, { waiverAccepted: body.waiverAccepted === true, refundTo: body.refundTo }) };
}))));
