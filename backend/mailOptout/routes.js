import { router } from '../routes.js';
import { readJsonBody } from '../httpBody.js';
import { setOptout } from './repository.js';

// The link in every Rundmail. One click on the page objects; the same page
// lets the person take it back ({ optedOut: false }).
router.post('/public/mail-optout/:token', async ({ req, params }) => {
  const body = (await readJsonBody(req)) ?? {};
  const result = await setOptout(params.token, body.optedOut !== false);
  if (!result) return { status: 404, body: { error: 'Ungültiger Link.' } };
  return { status: 200, body: result };
});
