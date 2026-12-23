# Database

PostgreSQL 16 with PostGIS 3.4. 114 tables in 41 migrations (counted on 23 December 2026). Every table has a primary key; most have `created_at`, and the tables that change have `updated_at`.

## How changes are made

- Migrations live in `db/migrations/NNN_name.sql` and run in order with `npm run db:migrate`.
- Each applied file is recorded with a checksum in `schema_migrations`. **Never edit a migration that has run in production.** Add a new file (`010_...sql`) instead. The migrator refuses to continue if an applied file has changed.
- Each migration runs in one transaction: it applies fully or not at all.
- `npm run db:reset` wipes everything and reloads demo data. It is blocked when `NODE_ENV=production`.

## Tables by area

| Migration | Tables |
|---|---|
| 001 foundation | `platform_settings`, `audit_log` (append-only) |
| 002 identity | `users`, `user_roles`, `credentials`, `devices`, `sessions`, `otp_challenges` |
| 003 riders | `rider_profiles`, `trusted_contacts`, `saved_places`, `family_members`, `places` |
| 004 drivers | `driver_profiles`, `driver_documents`, `verification_checks`, `ride_classes`, `vehicles`, `vehicle_documents`, `camera_installs`, `dress_code_acks`, `driver_status_log`, `driver_presence` |
| 005 pricing | `price_rules`, `zones`, `quotes`, `surcharges` |
| 006 trips | `trips`, `trip_stops`, `trip_offers`, `trip_events`, `trip_routes`, `pins`, `ratings`, `trip_messages` |
| 007 payments | `payment_methods`, `payment_intents`, `ledger_accounts`, `ledger_journals`, `ledger_entries` (append-only), `tips`, `fare_splits`, `payouts`, `refunds`, `invoices`, `vouchers`, `voucher_redemptions` |
| 008 safety | `incidents`, `incident_events`, `sos_alerts`, `response_units`, `dispatches`, `recordings`, `safe_places`, `zone_versions`, `risk_zones`, `risk_reports`, `demand_cells` |
| 009 corporate and network | `organisations`, `cost_centres`, `org_members`, `travel_policies`, `org_invoices`, `network_posts`, `moderation_actions`, `alerts`, `notifications` (outbox) |
| 010–022 | Features added later (uploads, Getaway, parcels, security companies, language access, route lock and others); see `db/migrations/` |
| 023 vehicle library | `vehicle_models`: one photo per make, model and colour, optional ride-class example; adds the `vehicle_photo` upload purpose |
| 025 profile photo | `users.photo_key`: the driver's (or rider's) own photo; adds the `profile_photo` upload purpose |
| 024 vehicle blueprints | `vehicle_models.painted_from`: the white photo a computer-painted colour was made from (null for a real photo) |
| 036 email confirmed | `users.email_verified_at`: only a confirmed email can be used for email sign-in. Staff addresses and addresses Apple/Google verified count as confirmed; other existing addresses wait until their owner confirms them |
| 037 vehicle checks | `vehicles.checked_at`, `vehicles.checked_by`: a vehicle is used for trips only after FUO checked it (vehicles already on file count as checked). `zone_versions.edited_by`: everyone who changed a danger-zone draft, so none of them can publish it (four-eyes rule) |
| 038 lost-item payments | `payment_intents.purpose` may be `lost_item`: the lost-item delivery fee is written down as its own payment before the card is charged, so a double tap or a retry charges it once |
| 039 favourite drivers | `favourite_drivers` (rider, driver, the trip it was saved from, when): up to 20 per rider, only drivers of the rider's own trips that started. `rider_profiles.favourites_first` (default on): the rider's switch. `trip_offers.favourite`: this offer went to a favourite first. Deleting either account removes the row |
| 040 Founding Riders Rewards | `promo_campaigns` (settings, status draft / active / paused, and the counters `participants` and `allocated_cents`: database rules refuse more riders than `max_participants` or more money than `budget_cents`, and only one campaign can be active). `promo_rewards` (one per rider per campaign and one per verified person, by a keyed hash of the ID number; the credit sits in one of six amounts: locked, available, reserved for a ride, redeemed, expired, forfeited, and a database rule makes them always add up to the reward; qualifying and required rides, joining date, deadline, unlock and expiry dates, on hold). `promo_reward_transactions` (append-only: every movement of credit with the balances after it, each with a unique key so it happens once). `promo_trip_checks` (one row per reward and trip: counted, excluded with the reason, or reversed). `promo_flags` (suspicious activity for staff). `trips.use_reward`, `reward_id`, `reward_reserved_cents`, `reward_cents`. Seeds the launch campaign as a **draft** |
| 041 verification email | `email_outbox` gains `text_body` (the plain-text version), `attempts`, `retry_at` (after a failed try) and `send_before` (too late to send after this). No new tables: the verification links live in Redis, as a hash, for 30 minutes |
| 042 sign-up email | `prelaunch_signups.email_verified_at`: when the person pressed "Verify my email" in the email FUO sent after they pre-registered on the website. Empty = not verified. A verified sign-up is never changed by the form |

Some tables exist so the data model is complete but are not used by any endpoint yet: `family_members`, `camera_installs`, `dress_code_acks`, `recordings`, `vouchers` and `voucher_redemptions`, and `fare_splits` charging. See [STATUS.md](STATUS.md).

## Locations

Locations are stored as PostGIS `geography(Point, 4326)`, which is longitude/latitude in WGS84. Zones are `geography(Polygon)`. "Nearest" searches use GiST indexes.
The prototype used an invented grid. Its places were converted to real Johannesburg GPS points with a fit on 11 known landmarks, accurate to within about 0.5 km.

## Money and the ledger

- Every amount is a `bigint` in **cents** (R60.50 = `6050`).
- **Fare split:** driver share = `floor((fare × (10000 − fee_bps) + 5000) / 10000)`. FUO keeps the rest, so the two always add up to the fare exactly. The default `fee_bps` is 2000 (20%), stored in `platform_settings`. Each quote and trip records the fee that applied, so changing the fee never changes past trips.
- Tips and waiting fees go **100% to the driver**. Card gateway fees are FUO's expense.
- **Double-entry ledger:** every money event is one `ledger_journals` row plus entries that **must sum to zero**. A deferred constraint trigger (`ledger_balanced`) rejects the transaction if they don't. Entries cannot be updated or deleted; mistakes are fixed with a reversing journal.
- Accounts: `gateway_clearing`, `bank`, `platform_revenue`, `gateway_fees`, `promotions`, `reward_credit`, `rider_wallet:<user>`, `driver_payable:<user>` and `corporate_receivable:<org>`.
- **Founding Riders reward credit** is not money until it pays for a ride. Giving or unlocking a reward only changes `promo_rewards` and `promo_reward_transactions`; no ledger journal, bank, card or gateway transaction. When credit pays for a ride, the ride's journal debits `reward_credit` (FUO's promotional expense) for that part, and the driver's share is still worked out on the full fare. Example: a R118.00 Premium fare paid with R91.50 credit and R26.50 by card: `gateway_clearing` +26.50, `reward_credit` +91.50, `driver_payable` −94.40 (80% of R118.00), `platform_revenue` −23.60.

Worked example (from the tested end-to-end run): a Saver fare of R60.50, plus R10 waiting, charged R70.50 to the card:

| Account | Debit (+) / Credit (−) |
|---|---|
| gateway_clearing | +70.50 |
| platform_revenue | −12.10 (20% of R60.50) |
| driver_payable:Thabo | −58.40 (R48.40 fare share + R10 waiting) |

A R20 tip then adds another journal: gateway_clearing +20.00 and driver_payable −20.00. The driver is owed R78.40 in total.

## Data protection (POPIA) notes for the database team

- Phone numbers, names, GPS trails and incident notes are personal information. Restrict direct database access to named people, and log it.
- No card numbers are stored, only gateway tokens, brand and last 4 digits.
- Favourite drivers: a rider sees a favourite's name, rating, car and trips together, never their location or whether they are online. *Download my data* lists the rider's favourites; deleting the account removes them.
- SMS codes are stored as HMAC hashes, passwords as argon2id hashes, and refresh tokens as SHA-256 hashes.
- A retention policy (how long to keep GPS trails, recordings and chat) is **not yet implemented**. It needs a legal decision first.

## Backups

Not configured. This is the hosting team's job. Use a managed PostgreSQL with point-in-time recovery, for example AWS RDS or Azure Database for PostgreSQL in the Cape Town or Johannesburg region, and test a restore before launch.
