// HTML emails. Every email the site sends goes through `layout`: the ALLI Run header, one white card, an optional button,
// and a footer. Email clients are old browsers: tables, inline styles, no web fonts, no SVG, nothing external but the
// logo PNG. Each email also has a plain-text version, which some people read and spam filters expect.

const GREEN = '#22C55E';
const INK = '#0F172A';
const MUTED = '#64748B';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Plain text to HTML paragraphs: blank lines split paragraphs, single newlines stay as line breaks. */
export const paragraphs = (text) => String(text ?? '').trim().split(/\n{2,}/)
  .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${INK}">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');

const base = (publicUrl) => String(publicUrl || '').replace(/\/$/, '');
/** An app path ('/referrals/run') or a full URL to a full URL on the member site. */
export const linkTo = (publicUrl, link) => (!link ? '' : /^https?:\/\//.test(link) ? link : `${base(publicUrl)}${link.startsWith('/') ? '' : '/'}${link}`);

/**
 * The frame every email shares. `content` is HTML for the inside of the card; `preheader` is the grey line inbox lists
 * show next to the subject; `cta` is { label, url }; `footer` is plain text under the card.
 */
export function layout({ publicUrl, preheader = '', heading = '', content = '', cta = null, footer = '' }) {
  const site = base(publicUrl);
  const button = cta?.url ? `
          <tr><td style="padding:6px 32px 30px">
            <table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td style="border-radius:999px;background:${GREEN}">
              <a href="${esc(cta.url)}" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:15px;font-weight:700;color:#06210F;text-decoration:none;border-radius:999px">${esc(cta.label)}</a>
            </td></tr></table>
          </td></tr>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(heading || 'ALLI Run')}</title></head>
<body style="margin:0;padding:0;background:#EEF2F5;-webkit-text-size-adjust:100%">
<span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all">${esc(preheader)}</span>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#EEF2F5">
  <tr><td align="center" style="padding:28px 12px">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;font-family:${FONT}">
      <tr><td style="background:#0E1116;border-radius:16px 16px 0 0;padding:18px 24px">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
          <td style="vertical-align:middle"><img src="${esc(site)}/img/email-logo.png" width="36" height="36" alt="ALLI" style="display:block;border:0;border-radius:9px"></td>
          <td style="vertical-align:middle;padding-left:10px;font-size:17px;font-weight:800;color:#FFFFFF;letter-spacing:.2px">ALLI <span style="color:${GREEN}">Run</span></td>
        </tr></table>
      </td></tr>
      <tr><td style="background:#FFFFFF;border-radius:0 0 16px 16px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
          ${heading ? `<tr><td style="padding:30px 32px 6px;font-size:22px;line-height:1.3;font-weight:800;color:${INK}">${esc(heading)}</td></tr>` : ''}
          <tr><td style="padding:14px 32px ${cta?.url ? '8px' : '26px'}">${content}</td></tr>${button}
        </table>
      </td></tr>
      <tr><td style="padding:18px 8px 0;font-size:12px;line-height:1.6;color:${MUTED};text-align:center">
        ${footer ? `${esc(footer)}<br>` : ''}ALLI Run · <a href="${esc(site)}" style="color:${MUTED}">${esc(site.replace(/^https?:\/\//, ''))}</a>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

/** The sign-in code: big, easy to copy, with how long it lasts and what to do if it was not you. */
export function codeEmail({ publicUrl, code, minutes }) {
  const digits = String(code);
  const content = `
    <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:${INK}">Enter this code in ALLI Run to sign in:</p>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 18px"><tr><td style="background:#F1F5F9;border:1px solid #E2E8F0;border-radius:14px;padding:16px 22px">
      <span style="font-family:'SF Mono',Menlo,Consolas,'Courier New',monospace;font-size:34px;font-weight:800;letter-spacing:10px;color:${INK}">${esc(digits)}</span>
    </td></tr></table>
    <p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:${MUTED}">It expires in ${esc(minutes)} minutes and works once.</p>
    <p style="margin:0;font-size:14px;line-height:1.6;color:${MUTED}">Didn't ask for it? Ignore this email: nobody can sign in without the code. ALLI Run staff will never ask you for it.</p>`;
  return {
    subject: `Your ALLI Run code: ${digits}`,
    text: `Your ALLI Run sign-in code is ${digits}\n\nIt expires in ${minutes} minutes and works once. If you did not request it, ignore this email. ALLI Run staff will never ask you for it.`,
    html: layout({ publicUrl, preheader: `Your sign-in code is ${digits}. It expires in ${minutes} minutes.`, heading: 'Your sign-in code', content }),
  };
}

/**
 * A notification as an email: the title as the heading, the message, and a button to the screen it is about.
 * `optional` notices (team, commission, announcements) say how to turn them off.
 */
export function noticeEmail({ publicUrl, title, body, link = null, cta = 'Open ALLI Run', optional = false }) {
  const url = linkTo(publicUrl, link) || base(publicUrl);
  const footer = optional ? 'You can turn these emails off in ALLI Run → Account → Notifications.' : '';
  return {
    subject: title.startsWith('ALLI Run') ? title : `ALLI Run: ${title}`,
    text: `${title}\n\n${body}\n\n${cta}: ${url}${footer ? `\n\n${footer}` : ''}`,
    html: layout({ publicUrl, preheader: String(body).split('\n')[0].slice(0, 140), heading: title, content: paragraphs(body), cta: { label: cta, url }, footer }),
  };
}

/** Any older plain-text email (staff alerts, legacy notices) wrapped in the same frame. */
export function plainEmail({ publicUrl, subject, text }) {
  const heading = String(subject).replace(/^ALLI Run:\s*/, '');
  return layout({ publicUrl, preheader: String(text).split('\n')[0].slice(0, 140), heading, content: paragraphs(text) });
}
