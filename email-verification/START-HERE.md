# FUO email verification: all the code in one folder

When someone adds their email address, FUO sends them the "Verify your email" email. They press the button, confirm on a FUO page, and the app shows their email as verified.

| Folder | What is in it | Where the project uses it |
|---|---|---|
| `1-email-design` | The email, its plain-text version and its pictures | `apps/api/emails/` |
| `2-server-code` | Makes the link, sends the email and shows the page behind the button | `apps/api/src/modules/email/`, except the two below |
| | `email.ts`: the connection to Postmark, the service that sends the emails | `apps/api/src/providers/` |
| | `check-email.ts`: sends one test email | `apps/api/src/tools/` |
| `3-app-screen` | The "Verify your email" screen in the app | `apps/mobile/src/app/` |
| `4-database` | The database change | `db/migrations/` |
| `5-tests` | The 17 automatic tests | `apps/api/test/` |
| `6-connections` | The lines changed in other files to connect the email to the server, the app and the website | in the files it names |
| `GUIDE.md` | How it works, and how to switch sending on | `docs/EMAIL_VERIFICATION.md` |

## For developers

- **It is already connected.** The server and the app on the `main` branch use this code, so there is nothing to copy or install. If your copy of the project is older, merge `main`.
- **These are copies**, made on 23 December 2026 so that everything can be read in one place. Make changes in the files in the last column. This folder doesn't update by itself.
- **No email goes out yet.** First connect a Postmark account: follow "Switch sending on" in `GUIDE.md`.
- There are no passwords or keys in this folder. Never add any.
