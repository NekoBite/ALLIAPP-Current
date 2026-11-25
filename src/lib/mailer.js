import nodemailer from 'nodemailer';
import { plainEmail } from './emails.js';

/**
 * Returns { send({to, subject, text, html}) }. An email sent with text only gets the ALLI APP HTML frame around it
 * (lib/emails.js), so every email looks the same. `publicUrl` is where the logo and links point.
 * Without SMTP_URL (local development) messages are printed to the log instead of sent.
 */
export function createMailer(smtp, log = console, { publicUrl = '' } = {}) {
  const withHtml = (msg) => ({ ...msg, html: msg.html ?? plainEmail({ publicUrl, subject: msg.subject, text: msg.text }) });
  if (!smtp.url) {
    return {
      async send(msg) {
        // The HTML is left out of the log: the text says the same, and it keeps sign-in codes readable there.
        log.info({ mail: { to: msg.to, subject: msg.subject, text: msg.text } }, 'SMTP_URL not set — email not sent');
      },
    };
  }
  const transport = nodemailer.createTransport(smtp.url);
  return {
    async send(msg) {
      const { to, subject, text, html } = withHtml(msg);
      await transport.sendMail({ from: smtp.from, to, subject, text, html });
    },
  };
}
