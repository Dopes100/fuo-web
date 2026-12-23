/** The pages behind "Verify my email", in the same look as the email. No scripts: one plain form that works in every browser. */
import { logoSvg } from '../../lib/brand.js';
import type { SignupLink } from '../prelaunch/signup-email.js';
import { escapeHtml } from './template.js';
import type { VerifyLink } from './verify.js';

const FONT = `Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;
const CSS = `:root{color-scheme:light only}*{box-sizing:border-box}
body{margin:0;background:#F6F4EE;color:#1E1B15;font:400 17px/27px ${FONT};-webkit-text-size-adjust:100%}
main{max-width:640px;margin:0 auto;padding:44px 20px 56px}
.logo{display:flex;justify-content:center;margin-bottom:32px}
.card{background:#fff;border-radius:24px;overflow:hidden}
.card>img{display:block;width:100%;height:auto;background:#ECEAE5}
.body{padding:44px 48px}
h1{margin:0 0 24px;font-size:38px;line-height:42px;font-weight:900;letter-spacing:-1px}
p{margin:0 0 16px;color:#68624F}p:last-child{margin-bottom:0}
b{color:#1E1B15;font-weight:600;overflow-wrap:anywhere}
form{margin:32px 0 16px}
button{display:block;width:100%;padding:17px 24px;border:0;border-radius:99px;background:#CDB877;color:#1E1B15;font:700 18px/24px ${FONT};cursor:pointer;-webkit-appearance:none;appearance:none}
button:hover{background:#D8C588}button:focus-visible,a:focus-visible{outline:3px solid #1E1B15;outline-offset:3px}
.note{font-size:14px;line-height:22px;text-align:center;text-wrap:balance}
.tick{display:block;margin-bottom:24px}
footer{padding:28px 16px 0;text-align:center;font-size:13px;line-height:20px;color:#68624F}
footer a{display:inline-block;margin-bottom:10px;color:#1E1B15;font-size:16px;line-height:24px;font-weight:700;text-decoration:none}
@media (max-width:620px){main{padding:28px 12px 40px}.body{padding:32px 24px}h1{font-size:31px;line-height:36px}.logo{margin-bottom:24px}}`;

const TICK = '<svg class="tick" width="56" height="56" viewBox="0 0 56 56" aria-hidden="true"><circle cx="28" cy="28" r="28" fill="#CDB877"/><path d="M17 28.6l7.6 7.6L39.4 21" fill="none" stroke="#1E1B15" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const ask = (email: string, where: string, not: string) => `<h1>Verify your email</h1>
<p>Is this your email address?<br><b>${escapeHtml(email)}</b></p>
${where}<form method="post"><button type="submit">Verify my email</button></form>
<p class="note">${not} Close this page and nothing changes.</p>`;

/** An account in the app. link: what the link is for; null = it no longer works. */
export function verifyPage(link: VerifyLink | null, year: number) {
  if (!link) return page('This link no longer works', `<h1>This link no longer works</h1>
<p>The link in our email works for 30 minutes, and only for the email address that is on your account now.</p>
<p>To get a new one, open the FUO app and go to <b>Account</b>, then <b>Verify your email</b>. If you don’t see it there, your email is already verified.</p>`, year);
  if (link.verified) return page('Your email is verified', `${TICK}<h1>Your email is verified</h1>
<p><b>${escapeHtml(link.email)}</b><br>is verified for your FUO account.</p>
<p>Thank you. You can close this page and go back to the FUO app.</p>`, year);
  return page('Verify your email', ask(link.email, link.phoneEnd ? `<p>It is on the FUO account with the phone number ending in <b>${escapeHtml(link.phoneEnd)}</b>.</p>\n` : '', 'Not your account?'), year);
}

/** A pre-registration on the website. */
export function signupPage(link: SignupLink | null, year: number) {
  if (!link) return page('This link no longer works', `<h1>This link no longer works</h1>
<p>The link in our email works for 24 hours.</p>
<p>If you have already verified your email, you’re on the list and there is nothing more to do. If not, pre-register again at <b>www.myfuo.com</b> and we’ll send you a new link.</p>`, year);
  if (link.verified) return page('You’re on the list', `${TICK}<h1>You’re on the list</h1>
<p>Thank you. Your email address is verified:<br><b>${escapeHtml(link.email)}</b></p>
<p>We’ll message you on launch day.</p>${link.inDraw ? `
<p>To enter the <b>iPhone 18 Pro draw</b>, do the other four steps on Instagram by 31 January 2027: follow our official FUO Instagram page, like the iPhone 18 Pro reel, comment <b>“MY FUO”</b> on it and tag at least 5 friends in the comments.</p>` : ''}`, year);
  return page('Verify your email', ask(link.email, `<p>It was used to pre-register with FUO, with the phone number ending in <b>${escapeHtml(link.phoneEnd)}</b>.</p>\n`, 'Not you?'), year);
}

function page(title: string, body: string, year: number) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no"><meta name="robots" content="noindex">
<title>${title} | FUO</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;900&amp;display=swap"><style>${CSS}</style></head>
<body><main><div class="logo">${logoSvg(undefined, 36)}</div>
<div class="card"><img src="email/banner.jpg" width="1200" height="432" alt=""><div class="body">
${body}
</div></div>
<footer><a href="https://www.myfuo.com">www.myfuo.com</a><br>&copy; ${year} FUO Technologies. All rights reserved.</footer></main></body></html>`;
}
