# Supabase Auth email delivery

FUO pre-registration confirmation emails are sent by Supabase Auth through Resend SMTP. Configure this in the Supabase dashboard under **Authentication → SMTP Settings**:

| Setting | Value |
| --- | --- |
| Enable custom SMTP | On |
| Sender email | A sender address on the domain verified in Resend |
| Sender name | FUO |
| Host | `smtp.resend.com` |
| Port | `465` |
| Username | `resend` |
| Password | The full Resend API key created for Supabase SMTP |

Save the settings in Supabase. Keep the Resend DKIM TXT and `rsend`/`send` CNAME records in Vercel DNS while Resend reports the domain as verified. These DNS records do not contain the SMTP password.

The Resend API key is a private credential. Enter it only in Supabase's SMTP password field. Do not put it in website JavaScript, `.env.example`, or any tracked file. If a key has been exposed, revoke it in Resend and create a replacement.

After saving, submit a pre-registration with an inbox you can access. If Supabase rejects the send, inspect the latest Resend email log and Supabase Auth logs; a delivery/configuration error does not by itself mean the DNS records should be removed. Supabase's default email service restricts recipients, so custom SMTP must be enabled for real users.

The signup integration also needs the SQL in [`supabase-prelaunch.sql`](supabase-prelaunch.sql) applied, and the production website URLs allowed under **Authentication → URL Configuration**.
