# FUO email verification: all the code in one folder

When someone adds their email address in the app, or fills in the pre-register form on the website, FUO sends them the "Verify your email" email. They press the button and confirm on a FUO page. Then the app shows their email as verified, or the website shows "You're on the list".

| Folder | What is in it | Where the project uses it |
|---|---|---|
| `1-email-design` | The email, its plain-text version and its pictures | `apps/api/emails/` |
| `2-server-code` | Makes the link, sends the email and shows the page behind the button | `apps/api/src/modules/email/`, except the three below |
| | `signup-email.ts`: the website's part, which saves a pre-registration as verified | `apps/api/src/modules/prelaunch/` |
| | `email.ts`: the connection to Postmark, the service that sends the emails | `apps/api/src/providers/` |
| | `check-email.ts`: sends one test email | `apps/api/src/tools/` |
| `3-app-screen` | The "Verify your email" screen in the app | `apps/mobile/src/app/` |
| `4-database` | The two database changes | `db/migrations/` |
| `5-tests` | The 34 automatic tests: 17 for the app, 17 for the website | `apps/api/test/` |
| `6-connections` | The lines changed in other files to connect the email to the server, the app, the website's form and the staff console | in the files it names |
| `GUIDE.md` | How it works, and how to switch sending on | `docs/EMAIL_VERIFICATION.md` |

## For developers

- **It is already connected.** The server, the app and the website on the `main` branch use this code, so there is nothing to copy or install. If your copy of the project is older, merge `main`.
- **These are copies**, made on 23 December 2026 so that everything can be read in one place. Make changes in the files in the last column. This folder doesn't update by itself.
- **No email goes out yet, and the website's pre-register form stays closed until it can.** First connect a Postmark account: follow "Switch sending on" in `GUIDE.md`.
- There are no passwords or keys in this folder. Never add any.
