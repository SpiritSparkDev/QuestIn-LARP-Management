// Add-on "Ticketweitergabe" (app_settings.ticket_transfer_enabled) on the account page: hand the own ticket on
// by code or link, and take over somebody else's. The rules live in backend/ticketTransfers.
import { api } from '/js/api.js';
import { escapeHtml, statusLabel } from '/js/formFields.js';
import { renderRichText } from '/js/richText.js';
import { formatCents } from '/js/extrasPicker.js';
import { notify } from '/js/notifications.js';

const PENDING_KEY = 'pendingTicketCode';
const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ROLE_LABELS = { sc: 'SC', nsc: 'NSC', helfer: 'Helfer', ticket: 'Direktanmeldung' };
const el = (id) => document.getElementById(id);

// A code from the link (?ticket=…) waits in this browser until the person is signed in, whichever way they do that
// (login, QuestIn-Konto, new account incl. confirmation mail).
export function rememberTicketCodeFromUrl() {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('ticket');
  if (!code) return;
  try { localStorage.setItem(PENDING_KEY, JSON.stringify({ code, at: Date.now() })); } catch { /* storage blocked: the code can still be typed in */ }
  url.searchParams.delete('ticket');
  window.history.replaceState(null, '', url.pathname + url.search + url.hash);
}

export function takePendingTicketCode() {
  try {
    const pending = JSON.parse(localStorage.getItem(PENDING_KEY));
    localStorage.removeItem(PENDING_KEY);
    return pending && Date.now() - pending.at < PENDING_MAX_AGE_MS ? String(pending.code) : null;
  } catch {
    return null;
  }
}

export const canGiveTicket = (registration) => ['pending', 'confirmed'].includes(registration.status) && !['orga', 'hilfs_orga'].includes(registration.conRole);

async function copy(input, button) {
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.select();
    document.execCommand('copy');
  }
  const label = button.textContent;
  button.textContent = 'Kopiert!';
  setTimeout(() => { button.textContent = label; }, 1500);
}

// ---- Give ----

let giving = null;
const refundRadios = () => [...document.querySelectorAll('input[name="ticket-refund-to"]')];
const refundChoice = () => refundRadios().find((r) => r.checked).value;
const setRefundChoice = (value) => refundRadios().forEach((r) => { r.checked = r.value === value; });

function renderGive(transfer) {
  el('ticket-give-create').hidden = Boolean(transfer);
  el('ticket-give-share').hidden = !transfer;
  el('ticket-give-revoke').hidden = !transfer;
  el('ticket-give-native').hidden = !transfer || !navigator.share;
  if (!transfer) return;
  setRefundChoice(transfer.refundTo);
  el('ticket-give-code').value = transfer.code;
  el('ticket-give-link').value = transfer.url;
}

export async function openGiveDialog(event, registration, extraWarning = '') {
  giving = event;
  el('ticket-give-lede').textContent = `Du gibst deinen Platz für „${event.name}“ an eine andere Person ab. Sobald sie den Code einlöst, bist du nicht mehr angemeldet. Bis dahin bleibt alles, wie es ist.`;
  el('ticket-give-money').textContent = registration.paidAt
    ? 'Das Ticket ist bezahlt und bleibt es auch nach der Weitergabe. Wie du dein Geld zurückbekommst, klärt ihr direkt untereinander.'
    : 'Das Ticket ist noch nicht bezahlt. Der offene Betrag geht mit dem Ticket auf die andere Person über.';
  // Promised to someone else in an earlier handover: nothing left to choose, but say so.
  const promised = registration.paidAt && registration.refundRecipientName;
  if (promised) el('ticket-give-money').textContent += ` Eine mögliche Erstattung der Orga geht weiterhin an ${promised}, das wurde bei einer früheren Weitergabe festgelegt.`;
  el('ticket-give-refund').hidden = !registration.paidAt || !(registration.amountDueCents > 0) || Boolean(promised);
  setRefundChoice('giver');
  el('ticket-give-warning').textContent = extraWarning;
  el('ticket-give-warning').hidden = !extraWarning;
  try {
    renderGive((await api.get(`/events/${event.id}/ticket-transfer`)).transfer);
    el('ticket-give-dialog').showModal();
  } catch (err) {
    notify(err.message, 'error');
  }
}

// ---- Take over ----

let onTaken = async () => {};
let shown = null;

function showRedeemStep(preview) {
  shown = preview;
  el('ticket-redeem-enter').hidden = Boolean(preview);
  el('ticket-redeem-preview').hidden = !preview;
  el('ticket-redeem-check').hidden = Boolean(preview);
  el('ticket-redeem-confirm').hidden = !preview;
}

function previewHtml(p) {
  const [y, m, d] = p.eventDate.split('-');
  const payment = p.paid ? 'Bereits bezahlt'
    : p.conPayer ? `Zahlung vor Ort beim Check-In${p.amountDueCents ? ` (${formatCents(p.amountDueCents)})` : ''}`
      : p.amountDueCents > 0 ? `Noch offen: ${formatCents(p.amountDueCents)} (zahlst du)`
        : p.amountDueCents === 0 ? 'Kostenlos' : 'Betrag legt die Orga noch fest';
  const rows = [
    ['Event', `${p.eventName} (${d}.${m}.${y})`], ['Von', p.giverName], ['Teilnahme als', ROLE_LABELS[p.conRole] ?? p.conRole],
    ['Status', statusLabel(p.status, p.conPayer)], ['Zahlung', payment],
    ...(p.refund ? [['Mögliche Erstattung', p.refund.to === 'receiver' ? 'geht an dich' : `geht an ${p.refund.name}`]] : []),
    ...(p.extras.length ? [['Extras', p.extras.map((e) => `${e.quantity}× ${e.name}`).join(', ')]] : []),
    ...(p.lodgingName ? [['Unterkunft', p.lodgingName]] : []),
  ];
  const own = p.ownRegistration;
  const whom = p.refund?.to === 'receiver' ? 'dir' : p.refund?.name;
  const stripe = {
    original: 'Bezahlt wurde über Stripe. Eine Erstattung kommt deshalb auf das Zahlungsmittel zurück, mit dem bezahlt wurde.',
    transfer: `Bezahlt wurde über Stripe. Stripe kann nur auf das Zahlungsmittel erstatten, mit dem ursprünglich bezahlt wurde, und das gehört einer anderen Person. Die Orga überweist ${whom} das Geld im Fall einer Erstattung deshalb selbst und fragt dafür nach der Bankverbindung.`,
  }[p.refund?.stripe] ?? '';
  const replaces = own && own.status !== 'cancelled'
    ? `Deine bisherige Anmeldung (${statusLabel(own.status)}) wird durch dieses Ticket ersetzt.${own.conRole !== p.conRole ? ` Du bist dann als ${ROLE_LABELS[p.conRole] ?? p.conRole} statt als ${ROLE_LABELS[own.conRole] ?? own.conRole} angemeldet, dein Charakter muss neu gewählt werden.` : ''}`
    : '';
  return `<dl class="ticket-summary">${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>
    ${replaces ? `<p class="notice-info"><span class="material-symbols-outlined" aria-hidden="true">info</span><span>${escapeHtml(replaces)}</span></p>` : ''}
    ${stripe ? `<p class="sub">${escapeHtml(stripe)}</p>` : ''}
    ${p.paid ? '<p class="sub">Den Ausgleich des Ticketpreises klärt ihr direkt untereinander.</p>' : ''}`;
}

async function checkCode() {
  try {
    const preview = await api.post('/ticket-transfers/preview', { code: el('ticket-redeem-code').value });
    el('ticket-redeem-summary').innerHTML = previewHtml(preview);
    el('ticket-redeem-waiver').hidden = !preview.needsWaiver;
    el('ticket-redeem-waiver-text').innerHTML = preview.needsWaiver ? renderRichText(preview.waiverText) : '';
    el('ticket-redeem-waiver-checkbox').checked = false;
    showRedeemStep(preview);
  } catch (err) {
    notify(err.message, 'error');
  }
}

export async function openRedeemDialog(code = '') {
  el('ticket-redeem-code').value = code;
  showRedeemStep(null);
  el('ticket-redeem-dialog').showModal();
  if (code) await checkCode();
}

export function initTicketTransfer({ onChanged }) {
  onTaken = onChanged;
  el('ticket-give-close').addEventListener('click', () => el('ticket-give-dialog').close());
  el('ticket-give-create').addEventListener('click', async () => {
    try {
      renderGive((await api.post(`/events/${giving.id}/ticket-transfer`, { refundTo: refundChoice() })).transfer);
    } catch (err) {
      notify(err.message, 'error');
    }
  });
  refundRadios().forEach((radio) => radio.addEventListener('change', async () => {
    // Without a code yet the choice is sent along when it is made.
    if (el('ticket-give-share').hidden) return;
    try {
      renderGive((await api.post(`/events/${giving.id}/ticket-transfer`, { refundTo: radio.value })).transfer);
      notify('Gespeichert.', 'success');
    } catch (err) {
      setRefundChoice(radio.value === 'giver' ? 'receiver' : 'giver');
      notify(err.message, 'error');
    }
  }));
  el('ticket-give-revoke').addEventListener('click', async () => {
    try {
      await api.delete(`/events/${giving.id}/ticket-transfer`);
      renderGive(null);
      notify('Der Code gilt nicht mehr. Du behältst dein Ticket.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    }
  });
  el('ticket-give-code-copy').addEventListener('click', (e) => copy(el('ticket-give-code'), e.currentTarget));
  el('ticket-give-link-copy').addEventListener('click', (e) => copy(el('ticket-give-link'), e.currentTarget));
  el('ticket-give-native').addEventListener('click', () => {
    navigator.share({ title: `Ticket für ${giving.name}`, text: `Hier kannst du mein Ticket für ${giving.name} übernehmen (Code ${el('ticket-give-code').value}):`, url: el('ticket-give-link').value })
      .catch(() => { /* closed without sharing */ });
  });

  el('ticket-redeem-open').addEventListener('click', () => openRedeemDialog());
  el('ticket-redeem-close').addEventListener('click', () => el('ticket-redeem-dialog').close());
  el('ticket-redeem-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (el('ticket-redeem-preview').hidden) return checkCode();
    if (!el('ticket-redeem-waiver').hidden && !el('ticket-redeem-waiver-checkbox').checked) {
      notify('Bitte stimme den AGB und der Einverständniserklärung zu.', 'error');
      return undefined;
    }
    el('ticket-redeem-confirm').disabled = true;
    try {
      const { eventName } = await api.post('/ticket-transfers/redeem', { code: el('ticket-redeem-code').value, waiverAccepted: el('ticket-redeem-waiver-checkbox').checked, refundTo: shown.refund?.to });
      el('ticket-redeem-dialog').close();
      notify(`Das Ticket für „${eventName}“ gehört jetzt dir. Bitte prüfe deine Angaben zur Anmeldung.`, 'success');
      await onTaken();
    } catch (err) {
      notify(err.message, 'error');
      if (err.body?.code === 'TERMS_CHANGED') await checkCode();
    } finally {
      el('ticket-redeem-confirm').disabled = false;
    }
    return undefined;
  });
}
