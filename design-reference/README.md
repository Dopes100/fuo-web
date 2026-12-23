# Design reference

- `prototype.html`: a copy of the FUO prototype page. The runnable prototype, with its map tiles and data, is in `apps/prototype`. The original FUO prototype with all five portals (rider, driver, admin, security, corporate). Open it in Chrome. This is the **design source**: new screens must match its layout, colours (see `apps/mobile/src/theme.ts`), Inter font and wording.
- `FUO-Product-Specification-v1.pdf`: the 22-page product specification.
- `fuo-logo.svg`: the logo, in the client's olive, used everywhere (over the photo on the app's home screen it is slightly brighter, `#8C8569`). Never white. More sizes in `logo-pack/`.
- `car/`: the vehicle images used by the prototype and the app.
- The verification email's design is in `apps/api/emails/`, where the server uses it. See `docs/EMAIL_VERIFICATION.md`.

The prototype keeps its data in the browser and has no real security. Use it for **how things look and behave**, never as server logic. The server logic is in `apps/api`.
