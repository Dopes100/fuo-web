# Email verification

The "Verify your email" email, the button in it, and the page the button opens. The app uses it for accounts, and the website uses it for the pre-register form. Built on 23 December 2026.

**It works end to end, but nothing is emailed yet.** Until an email service is connected, the app's emails are kept in the database table `email_outbox`, and the website's pre-register form stays closed: it says "Pre-registration isn't open yet" and saves nothing. See [Switch sending on](#switch-sending-on).

## What happens in the app

1. A person adds or changes their email (*Tell us about yourself*, *Personal details* or the driver application), or taps **Verify your email** in the app under Account.
2. The server emails them the approved design with their first name and a one-time link.
3. The button in the email opens a FUO page: *Is this your email address?*
4. They tap **Verify my email** on that page. The email is verified, and the app's screen updates by itself.

The page asks once more on purpose. Some mail programs open every link in an email by themselves to check it. If opening the link were enough, a stranger's address could become verified without its owner doing anything.

Only a verified email can be used to sign in. Sign-in codes haven't changed: they are still six digits.

## What happens on the website

1. A visitor fills in the pre-register form. The email address is required.
2. The sign-up is saved as **not verified**, the server sends the same email, and the website shows *Check your email*. From there they can send it again or use another address.
3. The button in the email opens the FUO page. They tap **Verify my email** and see *You're on the list*. The website notices within a few seconds and shows the same.
4. The staff console shows **Verified** or **Not verified** next to each sign-up, and can list or download only the verified ones.

Two choices to know about:

- **Everyone gets the same answer and an email**, also when the mobile number is already on the list. Otherwise anybody could use the form to find out which numbers have signed up.
- **The first person to verify gets the mobile number.** The link carries the whole form, and replaces a sign-up that nobody has verified. So a typing mistake in an email address doesn't block anyone: they fill in the form again. Once a sign-up is verified, the form can't change it.

## The rules

| Rule | App | Website |
|---|---|---|
| A link works for | 30 minutes | 24 hours |
| A link verifies | only the address it was sent to, while that address is still on the account | the form it was sent for |
| Emails sent | at most 5 an hour for one account, and 5 an hour to one address | at most 5 an hour and 10 a day to one address, and 10 forms a minute from one place |
| If the email service is down | tried again after 10 seconds, 1, 5 and 15 minutes, but never after the link has expired | the same |
| Kept on the server | a hash of the link in Redis, for 30 minutes. The link itself is only in the email | the form in Redis, under a hash of the link, for 24 hours |
| The email in `email_outbox` | kept | deleted after 30 days, and at once when the sign-up is withdrawn or deleted |

## Files

A copy of all of these is in one folder, [`email-verification/`](../email-verification/), to read or hand over. Make changes in the files below, not in the copies.

| File | What it is |
|---|---|
| `apps/api/emails/verify-email.html`, `verify-email.txt` | The approved design and its plain-text version |
| `apps/api/emails/images/` | The official logo, the banner and the social icons. The server serves them at `/email/<name>` |
| `apps/api/src/modules/email/verify.ts` | Makes the link and the email, and verifies the address |
| `apps/api/src/modules/email/page.ts`, `routes.ts` | The pages behind the button, one for the app and one for the website, in three states: ask, verified, link no longer works |
| `apps/api/src/modules/email/template.ts` | Fills in a design. It stops with an error if a value is missing |
| `apps/api/src/modules/email/outbox.ts` | Queues every FUO email and sends it, once |
| `apps/api/src/providers/email.ts` | The connection to Postmark. Another service goes here |
| `db/migrations/041_verification_email.sql` | New columns on `email_outbox` |
| `apps/mobile/src/app/confirm-email.tsx` | The app's screen |
| `apps/api/src/modules/prelaunch/signup-email.ts` | The website's part: sends the email for a sign-up and saves it as verified |
| `apps/website/index.html` | The pre-register form, *Check your email* and *You're on the list* (search for `id="sent"` and `sendSignup`) |
| `apps/console/js/sections/prelaunch.js` | *Verified* and *Not verified* for staff |
| `db/migrations/042_signup_email.sql` | `email_verified_at` on `prelaunch_signups` |
| `apps/api/test/email-verification.test.ts`, `prelaunch-email.test.ts` | The tests, for the app and for the website |

## Addresses

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/me/email/verification` | Sends the email again (signed in). Answers `{ sentTo: "email", expiresInS: 1800 }`, or `{ alreadyVerified: true }`. `429` after 5 in an hour. It replaces `/v1/me/email/code` and `/v1/me/email/verify` |
| `GET` | `/verify-email?token=…` | The page behind the button. Changes nothing |
| `POST` | `/verify-email?token=…` | The button on that page. Verifies the address |
| `POST` | `/v1/prelaunch/signups` | The website's form. Saves the sign-up as not verified and sends the email. Answers `{ ok, referralCode, already, verification: { ref, expiresInS: 86400 } }`. `429` after 5 emails in an hour to one address, `503` (`email_off`) while no email service is connected |
| `GET` | `/v1/prelaunch/verification?refs=…` | Was one of these links used? The website asks every 5 seconds while *Check your email* is open. A `ref` can't be used to verify |
| `GET`, `POST` | `/verify-signup?token=…` | The page behind the button for a website sign-up. Only `POST`, the button on it, verifies |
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

7. **Put the updated website live**, connected to the server: set `const API` in `apps/website/index.html` to the server's address, and add the website's address to `CORS_ORIGINS`. The Privacy Policy and Terms & Conditions links in the email open `https://www.myfuo.com/#privacy` and `/#terms`.
8. **Do one test sign-up on the website**: fill in the form, press the button in the email, and check that the staff console shows it as **Verified**.

The same switch also sends the sign-in codes and the receipts, because they use the same outbox.

In production the server refuses to start if sending is on and `PUBLIC_URL` isn't an https address.

## Try it on your own computer

With `OTP_DEV_ECHO=true` the app shows a button *Open the link (test mode)* after "Send the email", so no real email is needed. The website's form answers with the link too, as `verification.devUrl`, and works without an email service. To look at the email itself in a browser, with the server running:

```bash
npx tsx apps/api/src/tools/check-email.ts --save email.html
```

## Change the design

Edit `verify-email.html` and `verify-email.txt` together. The app and the website share them; only the first sentence differs, with `{{#pre_registered}}`. `{{first_name}}` is filled in, and `{{#first_name}}…{{/first_name}}` shows only when there is a value (`{{^first_name}}…{{/first_name}}` when there isn't). Values are made safe for HTML automatically. Don't change or recolour the logo.

## What has been tested

- **Automatically, for the app** (17 tests): the email's contents, the link, the button, expired, made-up and outdated links, a second press, an address typed by a stranger, the hourly limits, sending once with two servers running, retries and giving up.
- **Automatically, for the website** (17 tests): the whole journey, sending again, a typing mistake, one person as rider and driver, referrals, a stranger using somebody's number, the limits, bots, expired and made-up links, the draw line, the staff list and download, deleting the emails, and no email service.
- **In a browser, for the website:** the whole journey on a phone and a desktop size, every error message, and a very small phone.
- **In a browser, for the app:** the whole journey through the real app screen (its web version), the email, the page and back to the app; the page on phone and desktop widths.
- **Same as the approved sample:** with the same details, the server's email is identical to it, letter for letter.
- **Not tested yet:** a real Postmark account, the email inside the real Gmail, Outlook and Apple Mail, and the app on a real phone.

## Good to know

- The app's emails in `email_outbox` are never deleted. They hold the full text of each email, so decide how long FUO needs to keep them. The website's are deleted after 30 days (setting `retention_days`, `signupEmail`).
- The Privacy Policy and Terms links open the **website's** notices, which say the app will have its own at launch. When FUO's lawyers have written those, point `PRIVACY_URL` and `TERMS_URL` in `verify.ts` to them.
