import { getAppSettings } from '../appSettings/repository.js';
import { createInvitation } from '../invitations/repository.js';
import { sendInvitationEmail } from '../auth/mailer.js';
import { logger } from '../logger.js';
import { markAccountRequestsHandled } from './repository.js';

// Conversion link for a guest (Direktanmeldung): an invitation carrying
// `userId`, so redeeming it turns the existing row into a full account
// (backend/invitations/activate.js). Mailed right away when sendEmail is set
// and the person has an address. emailSent: true / false (failed) / null (not tried).
export async function createGuestConversion(member, { invitedBy, sendEmail = true }) {
  const { invitationTtlDays } = await getAppSettings();
  const invitation = await createInvitation({
    userId: member.id,
    email: member.email,
    firstName: member.firstName,
    lastName: member.lastName,
    nickname: member.nickname,
    groupId: member.group.id,
    invitedBy,
    ttlDays: invitationTtlDays,
  });
  let emailSent = null;
  if (sendEmail && invitation.email) {
    emailSent = true;
    try {
      await sendInvitationEmail(invitation.email, invitation.token, { account: invitation });
    } catch (err) {
      emailSent = false;
      logger.error('failed to send guest conversion email', { error: err.message, memberId: member.id });
    }
  }
  if (emailSent !== false) await markAccountRequestsHandled(member.id);
  return { invitation, emailSent };
}
