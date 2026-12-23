// Fills in the FUO verification email. Returns { subject, html, text }: send both parts, so email apps that don't show HTML still work.
//   verifyEmail({ firstName, verifyUrl })            the year is worked out when the email is sent
import { readFileSync } from 'node:fs';
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const HTML = read('./verify-email.html'), TEXT = read('./verify-email.txt');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fill(template, data, escape) {
  const section = /\{\{([#^])(\w+)\}\}((?:(?!\{\{[#^]\2\}\})[\s\S])*?)\{\{\/\2\}\}/g;      // {{#x}}shown when x is set{{/x}}  {{^x}}shown when it isn't{{/x}}
  let out = template;
  for (let before; before !== out;) { before = out; out = out.replace(section, (_, kind, name, body) => (Boolean(data[name]) === (kind === '#') ? body : '')); }
  return out.replace(/\{\{(\w+)\}\}/g, (_, name) => { if (data[name] == null) throw new Error(`verification email: ${name} is missing`); return escape(data[name]); });
}
const web = (u, name) => { if (u && !/^https:\/\/[^\s"'<>]+$/.test(u)) throw new Error(`verification email: ${name} must be an https link`); return u || ''; };
export function verifyEmail({ firstName, verifyUrl, expiresIn = '30 minutes', assetUrl = 'https://www.myfuo.com/email', privacyUrl = 'https://www.myfuo.com/#privacy', termsUrl = 'https://www.myfuo.com/#terms', social = {}, now = new Date() }) {
  if (!verifyUrl) throw new Error('verification email: verify_url is missing');
  const d = { first_name: String(firstName ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40), verify_url: web(verifyUrl, 'verify_url'), expires_in: expiresIn, asset_url: assetUrl, privacy_url: web(privacyUrl, 'privacy_url'), terms_url: web(termsUrl, 'terms_url'),
    instagram_url: web(social.instagram, 'instagram_url'), facebook_url: web(social.facebook, 'facebook_url'), tiktok_url: web(social.tiktok, 'tiktok_url'), x_url: web(social.x, 'x_url'), year: now.getFullYear() };
  d.has_social = d.instagram_url || d.facebook_url || d.tiktok_url || d.x_url;
  return { subject: 'Verify your email for FUO', html: fill(HTML, d, escapeHtml), text: fill(TEXT, d, String).replace(/\n{3,}/g, '\n\n') };
}
