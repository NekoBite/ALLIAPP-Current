import nodemailer from 'nodemailer';

/**
 * Returns { send({to, subject, text}) }.
 * Without SMTP_URL (local development) messages are printed to the log instead of sent.
 */
export function createMailer(smtp, log = console) {
  if (!smtp.url) {
    return {
      async send(msg) {
        log.info({ mail: msg }, 'SMTP_URL not set — email not sent');
      },
    };
  }
  const transport = nodemailer.createTransport(smtp.url);
  return {
    async send({ to, subject, text }) {
      await transport.sendMail({ from: smtp.from, to, subject, text });
    },
  };
}
