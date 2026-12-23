# FUO emails for Supabase

Four emails in the approved FUO design, ready to paste into Supabase under [Authentication → Emails](https://supabase.com/dashboard/project/_/auth/templates).

| Page in Supabase | Subject | Body: copy the whole file |
|---|---|---|
| Confirm sign up | `Verify your email for FUO` | [1-confirm-sign-up.html](1-confirm-sign-up.html) |
| Magic link or OTP | `Your FUO sign-in link and code` | [2-magic-link-or-otp.html](2-magic-link-or-otp.html) |
| Change email address | `Confirm your new email for FUO` | [3-change-email-address.html](3-change-email-address.html) |
| Reset password | `Reset your FUO password` | [4-reset-password.html](4-reset-password.html) |

Open a file, press GitHub's **Copy raw file** button (two small squares, top right), switch **Body** in Supabase to *source*, clear the box, paste and save. The preview there shows codes such as `{{ .Token }}` as they are. The real email fills them in.

## Before the first email goes out

1. **Put the two pictures online.** Every email loads the logo and the car from these addresses, so both must open in a browser:
   - https://www.myfuo.com/img/email/fuo-logo.png
   - https://www.myfuo.com/img/email/banner.jpg

   They are in `apps/website/img/email/` and go online with the website. To use Supabase Storage instead, upload the two files from `images/` to a public bucket, then replace `https://www.myfuo.com/img/email` with the bucket's address in all four files.
2. **Connect your own email service**, for example Postmark, as [custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp). Supabase's built-in service only sends to your own team, about 2 emails an hour. On the Free plan, a project made on or after 3 June 2026 can't save these templates until this is done.
3. **Raise the email limit** under [Rate Limits](https://supabase.com/dashboard/project/_/auth/rate-limits). With custom SMTP it starts at 30 emails an hour, which is too few for the iPhone advert.
4. **Turn off open and link tracking** in the email service. It rewrites the links, and then they don't work.
5. **Keep "Email OTP expiration" at 3600 seconds** (Authentication → Sign In / Providers → Email), because the emails say "1 hour".
6. **Check the addresses** under [URL Configuration](https://supabase.com/dashboard/project/_/auth/url-configuration): the Site URL, and every page or app link that a button should lead to.

## How the emails work

- **Name.** The greeting uses `first_name`, `full_name` or `name` from the sign-up. Without one it says "Hi there".
- **Pre-registration.** The first email has two versions of its opening sentence. Send `pre_registered: true` for people who pre-register, and it says "Thank you for pre-registering with FUO". Everyone else gets "Welcome to FUO".

  ```js
  await supabase.auth.signUp({
    email,
    password,
    options: { data: { first_name: 'Tendai', pre_registered: true } },
  })
  ```

- **Magic link or OTP.** One email with a button and a code. Check the code with `supabase.auth.verifyOtp({ email, token, type: 'email' })`. If the app has no place to type a code, delete the box under the button and change "Both expire" to "This link expires".
- **Change email address.** With "Secure email change" on, the old and the new address both get this email, and both must be confirmed.
- **Reset password.** The button signs the person in and opens the page you give as `redirectTo` in `resetPasswordForEmail`. That page must ask for the new password and save it with `supabase.auth.updateUser({ password })`.
- **"Token has expired or is invalid" straight away?** Some office mail filters open links before the person does, which uses them up. Supabase explains [two ways around it](https://supabase.com/docs/guides/auth/auth-email-templates#email-prefetching).
- **Social icons** are left out until FUO supplies its official links.

## Use one system for each form

This project's own server can already send the "Verify your email" email for the app and for the website's pre-register form (see `email-verification/`). Use that or Supabase for a form, not both.

## Tested

- Filled in with the template engine Supabase uses (Go `html/template`): with and without a name, with odd characters, long addresses, and codes of 6, 8 and 10 digits.
- Viewed at 320 to 1000 pixels wide in Chrome.
- Scored 0.1 in SpamAssassin, the spam checker behind Supabase's warnings. Supabase's own default email scores the same.

**Not tested:** a real Supabase project, and the real Gmail, Outlook and Apple Mail. Send each email to yourself before customers get one.
