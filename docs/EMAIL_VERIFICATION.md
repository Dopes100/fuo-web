# Email verification

The "Verify your email" email, the button in it, and the page the button opens. Built on 23 December 2026.

**It works end to end, but nothing is emailed yet.** Until an email service is connected, emails are kept in the database table `email_outbox`. See [Switch sending on](#switch-sending-on).

## What happens

1. A person adds or changes their email (*Tell us about yourself*, *Personal details* or the driver application), or taps **Verify your email** in the app under Account.
2. The server emails them the approved design with their first name and a one-time link.
3. The button in the email opens a FUO page: *Is this your email address?*
4. They tap **Verify my email** on that page. The email is verified, and the app's screen updates by itself.

The page asks once more on purpose. Some mail programs open every link in an email by themselves to check it. If opening the link were enough, a stranger's address could become verified without its owner doing anything.

Only a verified email can be used to sign in. Sign-in codes haven't changed: they are still six digits.

## The rules

| Rule | Value |
|---|---|
| A link works for | 30 minutes |
| A link verifies | only the address it was sent to, while that address is still on the account |
| Emails sent | at most 5 an hour for one account, and 5 an hour to one address |
| If the email service is down | tried again after 10 seconds, 1, 5 and 15 minutes, but never after the link has expired |
| Kept on the server | a hash of the link in Redis, for 30 minutes. The link itself is only in the email |

## Files

A copy of all of these is in one folder, [`email-verification/`](../email-verification/), to read or hand over. Make changes in the files below, not in the copies.

| File | What it is |
|---|---|
| `apps/api/emails/verify-email.html`, `verify-email.txt` | The approved design and its plain-text version |
| `apps/api/emails/images/` | The official logo, the banner and the social icons. The server serves them at `/email/<name>` |
| `apps/api/src/modules/email/verify.ts` | Makes the link and the email, and verifies the address |
| `apps/api/src/modules/email/page.ts`, `routes.ts` | The page behind the button, in its three states: ask, verified, link no longer works |
| `apps/api/src/modules/email/template.ts` | Fills in a design. It stops with an error if a value is missing |
| `apps/api/src/modules/email/outbox.ts` | Queues every FUO email and sends it, once |
| `apps/api/src/providers/email.ts` | The connection to Postmark. Another service goes here |
| `db/migrations/041_verification_email.sql` | New columns on `email_outbox` |
| `apps/mobile/src/app/confirm-email.tsx` | The app's screen |
| `apps/api/test/email-verification.test.ts` | The tests |

## Addresses

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/me/email/verification` | Sends the email again (signed in). Answers `{ sentTo: "email", expiresInS: 1800 }`, or `{ alreadyVerified: true }`. `429` after 5 in an hour. It replaces `/v1/me/email/code` and `/v1/me/email/verify` |
| `GET` | `/verify-email?token=…` | The page behind the button. Changes nothing |
| `POST` | `/verify-email?token=…` | The button on that page. Verifies the address |
| `GET` | `/email/{file}` | The pictures in the email |

When the address is verified, the app gets the live event `email_verified`, and `GET /v1/me` has `email_verified: true`.

## Switch sending on

1. **Give the server its public https address**, for example `https://api.myfuo.com`, and set `PUBLIC_URL` to it. The button and the pictures use this address, so people see it in the email.
2. **Open a Postmark account** and add the domain `myfuo.com`. Postmark shows two DNS records (DKIM and Return-Path). Add them where the domain is managed, and wait until Postmark shows both as verified. Without them the emails land in spam. Postmark also has to approve a new account before it can send to everyone.
3. **Set these on the server** (never in the app or on GitHub):

   ```
   PUBLIC_URL=https://api.myfuo.com
   EMAIL_PROVIDER=postmark
   POSTMARK_TOKEN=…            # Postmark > your server > API Tokens
   EMAIL_FROM=FUO <no-reply@myfuo.com>
   ```

4. **Add FUO's official social pages**, if you want their icons at the bottom of the email. An icon shows only when its address is set: `SOCIAL_INSTAGRAM_URL`, `SOCIAL_FACEBOOK_URL`, `SOCIAL_TIKTOK_URL`, `SOCIAL_X_URL`.
5. **Run the migrations** (`npm run db:migrate`) and restart the server. Its start-up line should say `email=postmark`.
6. **Send yourself one**, and open it in Gmail, Outlook and Apple Mail:

   ```bash
   npx tsx apps/api/src/tools/check-email.ts you@example.com
   ```

7. **Put the updated website live.** The Privacy Policy and Terms & Conditions links in the email open `https://www.myfuo.com/#privacy` and `/#terms`.

The same switch also sends the sign-in codes and the receipts, because they use the same outbox.

In production the server refuses to start if sending is on and `PUBLIC_URL` isn't an https address.

## Try it on your own computer

With `OTP_DEV_ECHO=true` the app shows a button *Open the link (test mode)* after "Send the email", so no real email is needed. To look at the email itself in a browser, with the server running:

```bash
npx tsx apps/api/src/tools/check-email.ts --save email.html
```

## Change the design

Edit `verify-email.html` and `verify-email.txt` together. `{{first_name}}` is filled in, and `{{#first_name}}…{{/first_name}}` shows only when there is a value (`{{^first_name}}…{{/first_name}}` when there isn't). Values are made safe for HTML automatically. Don't change or recolour the logo.

## What has been tested

- **Automatically** (17 tests): the email's contents, the link, the button, expired, made-up and outdated links, a second press, an address typed by a stranger, the hourly limits, sending once with two servers running, retries and giving up.
- **In a browser:** the whole journey through the real app screen (its web version), the email, the page and back to the app; the page on phone and desktop widths.
- **Same as the approved sample:** with the same details, the server's email is identical to it, letter for letter.
- **Not tested yet:** a real Postmark account, the email inside the real Gmail, Outlook and Apple Mail, and the app on a real phone.

## Good to know

- Rows in `email_outbox` are never deleted. They hold the full text of each email, so decide how long FUO needs to keep them.
- The Privacy Policy and Terms links open the **website's** notices, which say the app will have its own at launch. When FUO's lawyers have written those, point `PRIVACY_URL` and `TERMS_URL` in `verify.ts` to them.
