# FUO private test server

One script puts the FUO API, the staff console and HTTPS on one Ubuntu server, in **test mode**,
so two phones can run a real trip: sign up, approve the driver, request, match, pick up, PIN,
drive, complete, pay (test card), rate.

**Test mode means:**

- Sign-in codes are shown on the phone screen instead of being sent by SMS.
- Cards are test cards ("Add a test card (test mode)" in Account). No money moves.
- ID checks are simulated.
- Push messages, calls, WhatsApp and emails are not sent.

It is for the FUO team only, never for real riders. Going live with real customers needs the
real providers listed in `docs/SETUP.md` and `NODE_ENV=production`. Production refuses every
test mode.

## 1. What you need

| What | Notes |
|---|---|
| A cloud server with **Ubuntu 22.04 or 24.04** | 2 vCPU and 4 GB RAM recommended (1 vCPU / 2 GB works for a small test), 20 GB disk |
| **Ports 80 and 443 open** | In the cloud provider's firewall or security group. The script opens them in `ufw` when `ufw` is on |
| A web address (optional) | A DNS **A record**, for example `test.fuo.africa`, pointing to the server's IP. No address yet? The script offers `<ip>.sslip.io`, which works straight away |
| A Claude API key (optional) | Turns on the other languages: speaking a destination and chat translation. Without it FUO works in English. Create it at platform.claude.com > API keys. You can add it later |
| A Google key for road directions (optional) | Without it, road distances come from a free public service that can be slow. When it does not answer within 5 seconds, FUO estimates the distance itself. With a key, FUO asks Google (real roads, times with traffic). Make a **server** key in console.cloud.google.com, turn on the **Routes API** and billing, and limit the key to the Routes API. It is not the app's Maps SDK for Android key. Google bills each request: check Google's price list and set a budget alert. You can add it later with `--google-maps` |

The HTTPS certificate comes from Let's Encrypt automatically. It only works once the address
points to the server and port 80 is reachable from the internet.

## 2. Install (one command)

On the server:

```bash
git clone https://github.com/Takarima/fuo-platform.git
cd fuo-platform
sudo bash deploy/test-server/install.sh
```

The script:

1. Installs Docker the first time (`docker.io` and `docker-compose-v2` from Ubuntu).
2. Asks two questions: the web address, and the Claude key. The key is typed hidden.
3. Writes `deploy/test-server/.env` (private, mode 600) with new random passwords and keys.
   It is never committed (`.gitignore`).
4. Builds and starts the database, Redis, the API and Caddy (HTTPS).
5. Sets up the database and the staff accounts.
6. Waits for HTTPS, then runs the **full trip check**. This creates a test rider and a test
   driver, approves the driver, books, matches, picks up with the PIN, drives, completes and
   charges the test card. It must end with `FULL TRIP CHECK PASSED`.
7. Checks road directions: two test trips in Johannesburg and their route choices, with the
   time each answer took.
8. Prints the addresses and the staff password.

The first build takes a few minutes. At the end you see:

```
App server address (for the APK build):  https://<your address>
Staff console:                           https://<your address>/console/
Staff sign-in:                           admin@fuo.test   password: Fuo-…
```

Keep the staff password private. It is also in `.env` (`SEED_STAFF_PASSWORD`).

## 3. Build the Android app (APK) for this server

Build from the latest `main`. Full guide and common errors: `docs/ANDROID_BUILD.md`.
On your own computer:

```bash
cd apps/mobile
npm install
npx eas-cli login
npx eas-cli init        # first time only
npx eas-cli env:create --environment preview --name EXPO_PUBLIC_API_URL --value https://<your address> --visibility plaintext
npx eas-cli env:create --environment preview --name GOOGLE_MAPS_ANDROID_API_KEY --value <your key> --visibility sensitive
npx eas-cli build -p android --profile preview
```

- `EXPO_PUBLIC_API_URL` is the "App server address" the script printed, with `https://`.
- The Google Maps key needs "Maps SDK for Android" turned on. Without it the app closes when a
  map opens.
- If a variable already exists from an earlier build, add `--force` to replace it.
- EAS gives a download link to the `.apk`. Install it on both phones.

## 4. Test with two phones

Follow `LIVE_TEST.md` in this folder: one phone is the driver, one is the rider.

## Everyday commands

Run these on the server, inside the `fuo-platform` folder:

| Task | Command |
|---|---|
| Update to the latest code | `git pull`, then `sudo bash deploy/test-server/install.sh` (settings and test data are kept) |
| Add or change the Claude key | `sudo bash deploy/test-server/install.sh --ai-key` (press Enter instead to turn other languages off) |
| Use Google for road directions | `sudo bash deploy/test-server/install.sh --google-maps` (the key is typed hidden and tried with Google before it is saved; press Enter instead to go back to the free service) |
| Run the trip and directions checks again | `sudo bash deploy/test-server/install.sh --check` |
| See the API log | `sudo docker compose -f deploy/test-server/docker-compose.yml logs -f api` |
| See what is running | `sudo docker compose -f deploy/test-server/docker-compose.yml ps` |
| Restart the API | `sudo docker compose -f deploy/test-server/docker-compose.yml restart api` |
| Delete all test data and settings | `sudo bash deploy/test-server/install.sh --reset` (asks you to type `reset`) |

Each full trip check leaves one test rider (`+27825558…`) and one test driver (`+27825559…`,
plate `CHK … GP`) in the data. They are only test accounts.

## Safety notes

- **Private test only.** In test mode anyone who knows the address can sign up with any phone
  number, because the code is shown on screen. Share the address only with the test team.
- **Use sample photos.** Do not upload real ID documents, licences or bank letters to the test
  server. A clear photo of any document is enough for the test.
- **Wipe before launch.** Run `--reset` when testing ends. The live service runs on its own
  server with production settings (`docs/SETUP.md`), never on this one.
- The Claude key and the Google server key stay on the server in `.env`. They are never in the app.

## If something goes wrong

| Problem | What to do |
|---|---|
| `https://… does not answer yet` | The DNS record does not point to this server yet, or port 80/443 is closed in the cloud firewall. Fix it and run the script again. The sslip.io address avoids DNS problems |
| `FUO did not start` and port 80 or 443 is in use | Another web server (nginx, apache) runs on this machine. Stop it, or use a fresh server |
| `The full trip check failed at the step shown above` | The lines above it name the step and the reason. Send that output and the API log (command above) to the developer |
| `Google did not give directions with that key` | Nothing was changed. In Google Cloud, for the key's project: turn on the Routes API and billing, and check the key's limits (not limited to Android apps; if it is limited to server addresses, add this server's IP) |
| `The free directions service did not answer well` | The free public service is busy or down. Bookings still work: FUO estimates distances until it answers again. For steadier directions use Google (`--google-maps`) |
| `The settings file is missing but test data from an earlier install exists` | `.env` was deleted. Put it back, or start again with `--reset` |
| The app says "Network request failed" | The APK was built with the wrong `EXPO_PUBLIC_API_URL`. It must be the `https://` address the script printed. Rebuild |
| Building stops with `toomanyrequests` | Docker Hub limits downloads. Wait a few minutes and run the script again |
| The server runs out of memory during the build | Use a server with at least 2 GB RAM, or add swap |

Using `localhost` as the address works for a check on your own computer, with a local
certificate that phones do not trust. Phones need a real address or sslip.io.
