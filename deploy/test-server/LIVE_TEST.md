# Live test with two phones

This checks the whole trip on real phones: sign-up, driver approval, request, matching, pickup with
the PIN, live tracking, payment (test card) and rating. It takes about 30 minutes the first time.

## Before you start

- The test server is installed (`README.md`). The install ended with `FULL TRIP CHECK PASSED`.
- Both phones have the APK built from the latest `main` with this server's address.
- Two people, two phones, two different mobile numbers. Location is on for both.
- A laptop with the staff console open: `https://<your address>/console/`.
  Sign in with `admin@fuo.test` and the password the install printed.
- **Desk test or drive?** "Complete trip" only works within 1 km of the destination. To test
  without driving, choose a destination less than 1 km away. For a real drive, pick a short trip.

Steps 1 and 4 can run at the same time on the two phones.

## 1. Driver phone: sign up and apply

1. Open FUO and tap **Let's start your journey with FUO**. Tap **Sign up**, choose
   **Drive with FUO**, then **Continue**.
2. Type the mobile number and tap **Continue**. The code is shown on the screen
   ("Test mode code: …"). Type it and tap **Continue**.
3. Fill in the first name, last name and email, accept the terms, then tap
   **Continue to driver application**.
4. Complete the 5 steps of the driver application:
   - **Personal information**
   - **Driver documents**: ID or passport, driving licence, Professional Driving Permit (PrDP) and
     a profile photo. Use sample photos, not real documents.
   - **Vehicle information**: car, colour, plate, year and seats, then the registration papers,
     insurance certificate and roadworthy certificate. The car is saved as **Economy**.
   - **Payment information**: bank details, payout schedule and the **bank confirmation letter**.
   - **Review your application**, then **Submit application**, then **Done**.
5. The driver screen opens. It shows "Before you can drive · FUO is reviewing your application",
   and the online switch is off. That is correct until staff approve.

## 2. Laptop: approve the driver (staff console)

1. Open **Drivers**. The new driver is on the **Waiting for approval** tab.
2. Tap **Approve** next to each document. **View** shows the photo.
3. When every document is approved, **Approve driver** turns on. Tap it and confirm.
   Approving the driver also marks the car as checked.
4. Within about 10 seconds the driver phone drops the "Before you can drive" card.

**Verifications** in the console is only for riders. A rider lands there only if they used a
passport, if their ID number is already on another account, or if the date of birth on the ID
differs from the one they typed. Approve them there.

## 3. Driver phone: go online

1. Flip the switch next to **You are offline** and allow location.
2. FUO may first explain **Allow all the time** (location while the app is in the background).
   Either answer works for this test.
3. The screen shows **You are online**.
4. **Keep FUO open on the screen.** Push messages are off in test mode, so a new trip only
   appears while the app is open. FUO stops offering trips to a driver whose location is more
   than 60 seconds old.

## 4. Rider phone: sign up

1. Open FUO and tap **Let's start your journey with FUO**. Tap **Sign up**, choose
   **Ride with FUO**, then **Continue**. Type the number, then the code shown on the screen.
2. **Tell us about yourself**: fill it in and tap **Continue**.
3. **Account** (bottom bar), then **Add a test card (test mode)**. No real card is used and no
   money moves.
4. **Account**, then **Verify your identity**. FUO also asks for this at the first booking.
   - Tap **Verify my identity**, take the selfie, add a photo of an ID (a sample photo is fine),
     type the ID number, then tap **Verify**.
   - In test mode a valid **South African ID number** passes at once if its first 6 digits
     (YYMMDD) match the date of birth typed in step 2.
   - Each person uses their own ID number. The same number on two accounts goes to staff
     review, and so does a passport (console, **Verifications**).

## 5. The trip

1. **Rider**: on **Ride**, tap **Let's go** and enter the destination (search, or **Choose on the
   map**). If FUO shows road choices, pick one. Choose **Economy**, then tap
   **Let's go with Economy**.
   - Choose Economy because the driver's car is Economy, and FUO only offers a trip to a driver
     whose car matches the ride type.
   - The pickup is the rider's location. The driver must be within 12 km of it.
2. **Driver**: a "New trip · economy" card appears with a 15-second countdown. Tap **Accept**.
3. **Rider**: the driver, car and plate appear, with **Your trip PIN** (4 digits).
4. **Driver**: at the pickup (within 300 m), tap **I have arrived**.
   - If FUO says the driver is still too far, the PIN box appears anyway: the rider's PIN starts
     the trip when they meet.
5. **Driver**: type the rider's PIN under **Rider's PIN**, then tap **Start trip**.
   - Do **not** type the PIN backwards unless you are testing that on purpose. A backwards PIN
     starts the trip normally but sends a silent alarm to the console's **Control room**. Staff
     close it there.
6. **During the trip**: the rider sees the car move on the map.
   - Keep both apps open on the screen. If both phones stop sending their location for 60
     seconds, FUO raises an SOS. That is the safety design working.
   - Drive the road the rider chose. More than 200 m off it for 30 seconds, and FUO asks the
     rider "Is everything OK?". The rider answers with their PIN.
7. **Driver**: at the destination (within 1 km), tap **Complete trip**. The fare is taken from
   the test card.
8. **Rider**: the receipt appears. Rate the driver with the stars. A tip is optional.
9. **Driver**: the **Earnings** card shows the trip under "Owed to you".

The trip passes when all 9 steps work.

## 6. Also try

- **Chat**: both phones, during the trip. With the Claude key set (`install.sh --ai-key`), write
  in another language and the other phone sees it translated. **Say where you're going** (the
  microphone on **Ride**) takes a destination spoken in another language. Without the key, FUO
  works in English.
- **SOS**: tap SOS on either phone during a trip. The alert appears in the console's
  **Control room**, where staff close it. In test mode no SMS is sent to anyone.
- **Cancel**: book, then cancel from **Ride details**. Any fee is charged to the test card only.
- **No driver**: book while the driver is offline. FUO keeps looking for up to 3 minutes, then
  shows "No driver available".

## What is simulated in test mode

| Feature | In test mode |
|---|---|
| Sign-in codes by SMS | Shown on the phone screen |
| Card payments | Test card, no money moves |
| ID checks (selfie and ID) | Simulated: a valid SA ID with matching date of birth passes |
| Push messages | Off: keep the app open |
| Masked calls, WhatsApp, SMS to trusted contacts, emails | Not sent |
| Payouts to drivers | Recorded, not paid |

These are real: GPS, maps, prices, matching, live tracking, the PIN, Route Lock, SOS alerts in
the console, chat, receipts, ratings, and the other languages once the Claude key is set.

## Messages you might see

| Message | What it means |
|---|---|
| "You cannot go online yet" | The driver or one of their documents is not approved yet. Approve them in the console |
| "Your location is … from the pickup" | The driver is more than 300 m away. Drive closer, or start with the rider's PIN when you meet |
| "Your location is … from the drop-off" | Finish within 1 km of the destination |
| "That PIN does not match" | Ask the rider for the PIN on their screen. After too many wrong PINs, staff must help |
| "Add a card or top up your wallet." | Rider: **Account**, then **Add a test card (test mode)** |
| "Verify your identity once before your first ride." | Rider: **Account**, then **Verify your identity** |
| "Tell us about yourself first." | Rider: finish the profile |
| "No driver available" | The driver was offline, more than 12 km away, has a different ride type, did not accept within 15 seconds, or had FUO closed. Check the driver screen says **You are online**, then book again |
| "This price has expired. Get a new price." | Go back and choose the ride again |
| "Finish your current trip first" | The rider still has a trip open |
| "Network request failed" | The APK was built with the wrong server address. Rebuild it (`README.md`, step 3) |

If a step fails, note the time and the message, and send them with the API log
(`README.md`, "Everyday commands").
