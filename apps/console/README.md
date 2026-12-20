# FUO staff console

A web console for FUO staff. It covers the control room, drivers, identity checks, the help desk, payments, promotions and rewards (FUO Founding Riders Rewards), FUO Getaway holidays, pre-registrations from the launch website, users and trips, risk and demand, the driver network and alerts, company accounts and the audit log. It is plain HTML, CSS and ES-module JavaScript. There is no build step and nothing to install.

## Run it

1. Start the API (`apps/api`). By default the console talks to `http://localhost:8080`.
2. Serve this folder with any static file server, for example:
   - `npx serve apps/console`
   - `python3 -m http.server 8791 --directory apps/console`

   Opening `index.html` straight from disk (`file://`) won't work, because browsers block ES modules there.
3. Open the URL it prints and sign in with a staff email and password.

## Point it at another API

Edit `config.js`:

```js
window.FUO_API_URL = 'https://api.fuo.co.za';
```

The API must allow the console's address in CORS. Set `CORS_ORIGINS` on the API to the console's origin, for example `CORS_ORIGINS=https://console.fuo.co.za`. You can list several origins separated by commas. In development, `*` allows any origin.

## Rider app download links

The "Get the FUO app" buttons (sign-in page, and the compact row in the top bar) read their addresses from `config.js` too:

```js
window.FUO_APP_LINKS = {
  apk: 'https://dl.fuo.co.za/fuo-latest.apk',
  play: 'https://play.google.com/store/apps/details?id=africa.intellik.fuo',
  apple: 'https://apps.apple.com/app/id0000000000',
};
```

Leave a link empty until the app is published there: that button then shows "Coming soon" instead of opening a dead page.

## What each role sees

| Role | Sections |
| --- | --- |
| admin | everything |
| security | Control room |
| support | Help desk, Verifications, Getaway |
| analyst | Risk and demand, Pre-registrations (counts only), Promotions and Rewards (read only) |
| corporate_admin | Company |

## Notes

- Sign-in tokens are kept in `sessionStorage` only, so closing the tab signs you out. The console refreshes the access token automatically.
- The control room updates live over the WebSocket (`/v1/ws`). It also checks for new alerts every 15 seconds while the live feed is down, and every 60 seconds while it is up.
- When the API uses test providers (mock payments or ID checks), a "Test mode" badge appears in the top bar.
- Fonts (Inter, SIL Open Font License, see `fonts/OFL.txt`) and the FUO logo are served from this folder.
