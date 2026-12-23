# FUO verification email

The design and the template. **It is not connected to the server yet**, so the button in the sample does nothing.

| File | What it is |
|---|---|
| `verify-email.html` | The email. Works at any width, with a separate button for Outlook on Windows |
| `verify-email.txt` | The plain-text version, sent together with the HTML |
| `fill.mjs` | Fills in the first name, link and year. Returns `subject`, `html` and `text` |
| `fill.test.mjs` | Quick checks: `node design-reference/email/fill.test.mjs` |
| `images/` | The official logo (unchanged file from the logo pack), the website's car and route, and the social icons |
| `sample.eml` | A filled-in sample. Open it in Outlook or Apple Mail to see it there |

```js
import { verifyEmail } from './fill.mjs';
const { subject, html, text } = verifyEmail({ firstName, verifyUrl, social: { instagram: 'https://…' } });
```

No first name gives "Hi there,". A social icon only appears when its link is given. The year is the year the email is sent.

## Before it goes live

1. **The button needs a link.** Today the server emails a 6-digit code (`sendEmailCode` in `apps/api/src/modules/identity/profile.ts`, confirmed at `POST /v1/me/email/verify`). Add a one-time link with the same 30-minute limit. Let it open a page with a Confirm button, because some mail scanners open links by themselves.
2. **Send both versions.** `sendEmails` in `apps/api/src/modules/payments/receipts.ts` sends only `HtmlBody`. It also needs `TextBody`, and `email_outbox` needs a text column (a new migration).
3. **Host `images/`** at `https://www.myfuo.com/email/`, or pass another `assetUrl`.
4. **Privacy Policy and Terms & Conditions** open in a pop-up on the website, so `/#privacy` and `/#terms` don't lead anywhere yet.
5. **Add FUO's official social pages.** None are on file.
6. **Set up sending.** `EMAIL_PROVIDER` is `outbox` by default: emails are stored, not sent. The sender should be an address at myfuo.com.

## What has been checked

In a browser: 14 screen widths from 320 to 1920 px, pictures off, no style support, colours forced to dark (readable, though the button label turns white on gold and is fainter), and the code path that Outlook on Windows uses. **Not yet checked inside the real Gmail, Outlook and Apple Mail apps.**
