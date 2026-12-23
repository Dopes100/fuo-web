/**
 * Sends one "Verify your email" email to an address you choose, through the email service in .env. It checks the account and the
 * sender address, and shows how the email looks in the real Gmail, Outlook and Apple Mail:
 *   npx tsx apps/api/src/tools/check-email.ts you@example.com
 *   docker compose exec api node apps/api/dist/tools/check-email.js you@example.com
 * Its button opens the page "This link no longer works", because there is no account behind it.
 * To only look at the email in a browser (the API must be running, for the pictures):
 *   npx tsx apps/api/src/tools/check-email.ts --save email.html
 */
import '../env.js';
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../config.js';
import { createEmail } from '../providers/email.js';
import { verificationEmail } from '../modules/email/verify.js';

async function main() {
  const [to, file] = process.argv.slice(2);
  if (!to || (to === '--save' && !file)) { console.error('Give the address to send to, or --save and a file name.'); process.exit(1); }
  const cfg = loadConfig();
  const email = verificationEmail(cfg, 'Tendai', `${cfg.PUBLIC_URL}/verify-email?token=sample`, new Date());
  if (to === '--save') { writeFileSync(file!, email.html); console.log(`Saved. Open ${file} in a browser.`); return; }
  const service = createEmail(cfg);
  if (!service) { console.error('EMAIL_PROVIDER is "outbox", so nothing is sent. Configure EMAIL_PROVIDER=resend (RESEND_API_KEY) or postmark (POSTMARK_TOKEN), plus EMAIL_FROM (docs/EMAIL_VERIFICATION.md).'); process.exit(1); }
  const r = await service.send({ to, ...email });
  if (!r.ok) { console.error(`NOT SENT. ${service.name} said: ${r.error}`); process.exit(1); }
  console.log(`SENT to ${to} from ${cfg.EMAIL_FROM} (${service.name} reference ${r.ref}). Now open it on a phone and a computer.`);
  if (!cfg.PUBLIC_URL.startsWith('https://')) console.log(`Its pictures and button will not work for others: PUBLIC_URL is ${cfg.PUBLIC_URL}, not an https address.`);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
