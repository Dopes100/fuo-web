"""Builds the FUO Business Requirements Document (HTML for printing to PDF)."""
import html

LOGO = '<svg viewBox="0 -7 1320 366" class="logo"><g fill="currentColor"><path d="M0 0H356.25V52.5H58.8V96.75H0ZM0 142H265.3V194.75H58.8V353.12H0Z"/><path d="M406.5 0V236.12C406.5 300.74 482.16 353.12 600.41 353.12C718.66 353.12 794.33 300.74 794.33 236.12V0H737.33V227.38C737.33 271.17 683.56 301.62 600.42 301.62C517.29 301.62 463.52 271.17 463.52 227.38V0Z"/><path fill-rule="evenodd" d="M1213.75 175.88C1213.75 278.81 1135.85 358.12 1026.12 358.12C916.4 358.12 838.5 278.81 838.5 175.88C838.5 72.94 916.4 -6.38 1026.12 -6.38C1135.85 -6.38 1213.75 72.94 1213.75 175.88ZM1156.62 176.12C1156.62 249.45 1105.05 305.38 1026.12 305.38C947.2 305.38 895.62 249.45 895.62 176.12C895.62 102.8 947.2 46.88 1026.12 46.88C1105.05 46.88 1156.62 102.8 1156.62 176.12Z"/><path d="M1260.75 299.8H1320V353.12H1260.75Z"/></g></svg>'

# status keys
ST = {'B': ('Built & tested', 'b'), 'T': ('Built · test mode', 't'), 'P': ('Prototype / app not on phone yet', 'p'),
      'N': ('Not built', 'n'), 'F': ('Needs FUO', 'f'), 'D': ('Decision: not planned', 'd')}

def tag(k):
    t, c = ST[k]
    return f'<span class="st {c}">{t}</span>'

def e(s):
    return html.escape(s, quote=False).replace('**', '')

def reqs(prefix, rows):
    out = ['<table class="req"><thead><tr><th style="width:9%">ID</th><th>Requirement</th><th style="width:8%">Priority</th><th style="width:17%">Status</th></tr></thead><tbody>']
    for i, r in enumerate(rows, 1):
        text, pri, st = r[0], r[1], r[2]
        note = f'<div class="note">{r[3]}</div>' if len(r) > 3 and r[3] else ''
        out.append(f'<tr><td class="id">{prefix}-{i:02d}</td><td>{text}{note}</td><td class="pri {pri.lower()}">{pri}</td><td>{tag(st)}</td></tr>')
    out.append('</tbody></table>')
    return '\n'.join(out)

def table(head, rows, cls=''):
    h = ''.join(f'<th>{x}</th>' for x in head)
    b = ''.join('<tr>' + ''.join(f'<td>{c}</td>' for c in r) + '</tr>' for r in rows)
    return f'<table class="{cls}"><thead><tr>{h}</tr></thead><tbody>{b}</tbody></table>'

S = []   # sections: (num, title, html)
def sec(num, title, body):
    S.append((num, title, body))

# ---------------------------------------------------------------- 1
sec('1', 'Executive summary', f'''
<p class="lead">FUO is a new e-hailing and mobility platform by Intellik Africa. It gives riders more ways to travel, more safety on every trip and clear, fixed prices, and gives drivers a fairer share: FUO takes 20% of the fare, so drivers keep 80%, plus all tips and waiting fees.</p>
<p>FUO goes beyond ordinary ride-hailing. One app covers everyday rides from compact cars to 7-seat SUVs and 13-seat shuttles, parcels with proof of delivery, and premium services: Executive Shuttle, Drive My Car, FUO Women, FUO Assist, FUO Pets, VIP Escort &amp; Protection through licensed security companies, and FUO Getaway holiday travel.</p>
<p>Safety is designed in rather than added on: one-tap SOS, a PIN at pickup with a silent duress option, Route Lock that watches the agreed road, red-zone awareness, trip sharing and a control room console.</p>
<p>This document sets out what the business needs FUO to do, the rules it must follow and the current state of delivery. Each requirement carries an ID, a priority and an honest status.</p>
<div class="kpis">
 <div><b>20%</b><span>FUO commission; drivers keep 80%</span></div>
 <div><b>90%</b><span>Drivers keep on their first 20 rides (launch offer)</span></div>
 <div><b>13</b><span>Ride and delivery classes</span></div>
 <div><b>316</b><span>Automated server tests passing</span></div>
</div>
<h3>Where FUO is today (16 December 2026)</h3>
<ul>
<li><b>Built and tested:</b> the server (API and database) for every feature in this document, a clickable prototype, a rider and driver mobile app (checked in its web build), a staff web console and a pre-registration API for the launch website. 316 automated tests pass against a real database.</li>
<li><b>Test mode:</b> outside services (card payments, SMS, maps and road routing, ID checks, push notifications, WhatsApp, masked calls, flight data, bank payouts, AI translation) run with stand-ins until FUO signs up with each provider. No real money moves yet.</li>
<li><b>Not yet done:</b> Android and iOS testing on real phones (the first Android build crashed at launch; a fix has been pushed and must be confirmed), the launch website front end, Getaway screens in the mobile app, payment screens in the console, provider contracts, legal documents, a security test and app store release.</li>
</ul>''')

# ---------------------------------------------------------------- 2
sec('2', 'Document control', table(['Item', 'Detail'], [
    ['Document', 'FUO Business Requirements Document (BRD)'],
    ['Version', '1.0 draft'], ['Date', '16 December 2026'],
    ['Owner', 'Intellik Africa (FUO)'], ['Status', 'Draft for review and sign-off'],
    ['Classification', 'Confidential: FUO team, developers and approved partners only'],
    ['Sources', 'FUO owner instructions and specifications (VIP Escort &amp; Protection, FUO Getaway, Secure Payments, Route Lock), the FUO prototype, the fuo-platform code repository and its status record (docs/STATUS.md)'],
    ['Related documents', 'Website brief (docs/website), API reference (docs/API.md), Architecture (docs/ARCHITECTURE.md), Android build guide (docs/ANDROID_BUILD.md)'],
]) + '''<h3>Status labels used in this document</h3>''' + table(['Label', 'Meaning'], [
    [tag('B'), 'Implemented and covered by automated tests that pass against a real database.'],
    [tag('T'), 'Works end to end with a stand-in provider (no real money, SMS or ID check). Needs FUO\'s provider account to go live.'],
    [tag('P'), 'Shown in the prototype, or built in the app but not yet run on a real Android or iOS phone.'],
    [tag('N'), 'Not built yet.'],
    [tag('F'), 'Needs a contract, account, legal document or decision from FUO.'],
    [tag('D'), 'Deliberately not planned (a business decision).'],
]) + '<p class="small">Priorities follow MoSCoW: <b>Must</b> for launch, <b>Should</b> soon after launch, <b>Could</b> when there is capacity.</p>')

# ---------------------------------------------------------------- 3
sec('3', 'Business background and problem', '''
<p>Riders and drivers in South Africa and the wider region use ride-hailing every day, but the usual experience leaves gaps that FUO is designed to close.</p>
''' + table(['The usual experience', 'The FUO experience'], [
    ['Expensive rides and surprise surcharges', 'Fixed, competitive fares shown before booking; no surge pricing'],
    ['Limited travel options', '13 ride and delivery classes plus special services: Executive Shuttle, Drive My Car, VIP Escort &amp; Protection, FUO Women, Assist, Pets, Getaway'],
    ['Driver frustrations: high commission, little protection', 'FUO takes 20% (drivers keep 80%), 90% on the first 20 rides, tips and waiting fees 100% to the driver, driver SOS and "I feel unsafe" alert'],
    ['Limited flexibility', 'Up to 5 stops, schedule ahead, ride for someone else, split fares, company accounts, choose the exact car class and group size'],
    ['Safety as an afterthought', 'SOS, PIN at pickup with silent duress, Route Lock, red-zone awareness, trip sharing, parcel proof of delivery, control room'],
    ['One language, typing only', 'Say the destination in your own words, chat translated into each person\'s language, read-aloud trip updates'],
], 'cmp') + '''
<p class="small">FUO marketing does not name other companies. Comparisons are made with "the usual experience" or "other ride-hailing apps".</p>''')

# ---------------------------------------------------------------- 4
sec('4', 'Business objectives and success measures', table(['#', 'Objective', 'How it is measured', 'Proposed target (to be agreed)'], [
    ['O1', 'Launch with a ready base of drivers and riders', 'Pre-registrations by role and city', 'Set per launch city before marketing starts'],
    ['O2', 'Be the fairer choice for drivers', 'Average driver share of fares; driver retention after 90 days', '80% standard share; retention target to be set'],
    ['O3', 'Make every trip feel safe', 'SOS response time; incidents per 10,000 trips; false-alarm rate of Route Lock', 'Response time and false-alarm limits set during the pilot'],
    ['O4', 'Offer more choice than ordinary e-hailing', 'Share of trips using special services and delivery', 'Tracked from launch'],
    ['O5', 'Run reliably at scale', 'Booking success rate, API p95 latency, uptime', '99.9% availability; p95 under 300 ms on production servers'],
    ['O6', 'Handle money correctly', 'Ledger reconciliation against the payment gateway', 'Zero unexplained differences each day'],
    ['O7', 'Respect privacy and the law', 'POPIA compliance review; data requests completed on time', 'All requests within legal time limits'],
]) + '<p class="small">Targets are proposals for the FUO leadership to confirm; they are not commitments already measured.</p>')

# ---------------------------------------------------------------- 5
sec('5', 'Scope', '<div class="two"><div><h3>In scope</h3><ul>'
    + ''.join(f'<li>{x}</li>' for x in [
        'Rider app (Android, iOS) and driver mode in the same app',
        'Ride classes, special services and parcel delivery',
        'Dispatch and matching, live trips and tracking',
        'Safety: SOS, PIN, duress, Route Lock, hotspots, control room',
        'Payments: card hold and capture, wallet, split fares, cash (optional), refunds, receipts',
        'Driver earnings, payouts and the launch offer',
        'VIP Escort &amp; Protection with licensed security companies',
        'FUO Getaway holiday travel',
        'Company (corporate) accounts',
        'Help desk, lost items and in-app support',
        'Staff web console: control room, drivers, verifications, help desk, payments, users, risk, audit',
        'Languages, translation and accessibility',
        'POPIA tools: consents, export, deletion, retention',
        'Pre-launch website and pre-registration',
    ]) + '</ul></div><div><h3>Out of scope for launch</h3><ul>'
    + ''.join(f'<li>{x}</li>' for x in [
        'Surge pricing (business decision: fixed prices)',
        'Riders bidding their own price',
        'Per-minute waiting charge at pickup (the no-show fee covers long waits)',
        'Offline maps (only offline SOS by SMS is built)',
        'In-car GPS tracker hardware (decision pending)',
        'Food delivery and other marketplaces',
        'Countries other than South Africa at launch: prices are in rand at South African rates; each new country needs its own currency, price list and legal review',
    ]) + '</ul></div></div>')

# ---------------------------------------------------------------- 6
sec('6', 'Stakeholders and user roles', table(['Role', 'Who', 'Main needs'], [
    ['Rider', 'Members of the public, tourists, families', 'Book quickly, know the price and the car, feel safe, get help'],
    ['Driver', 'Independent drivers and fleet drivers', 'Fair earnings, steady trips, safety, quick payouts'],
    ['Fleet owner', 'Owners of several vehicles', 'Register cars and drivers, see earnings'],
    ['Security company', 'PSIRA-licensed security providers', 'Receive VIP Escort &amp; Protection requests, approve, quote, assign cleared officers'],
    ['Corporate client', 'Companies paying for staff travel', 'Travel policy, cost centres, monthly invoices'],
    ['Parcel sender / receiver', 'Anyone sending or receiving goods', 'Proof of pickup and delivery, tracking'],
    ['Control room operator', 'FUO security staff', 'See incidents live, dispatch response units, resolve'],
    ['Support agent', 'FUO help desk', 'Answer tickets, lost items, fare questions'],
    ['Administrator', 'FUO operations', 'Approve drivers and documents, manage users, fees, settings, vehicle library'],
    ['Analyst', 'FUO management', 'Demand, sign-ups and reports (read only)'],
    ['FUO leadership', 'Intellik Africa', 'Pricing, promotions, partners, launch decisions'],
]))

# ---------------------------------------------------------------- 7
sec('7', 'Business rules', '<h3>7.1 Money</h3>' + table(['Rule', 'Value'], [
    ['FUO commission', '20% of the fare; the driver gets 80%. Admin can change it with a step-up code and a reason; it applies to new trips only and is audited.'],
    ['Driver launch offer', 'FUO takes 10% (driver keeps 90%) on each driver\'s first 20 completed rides, then 20%. Fixed on the trip when the driver accepts. Ride-hailing only (not Getaway). Can be switched off by admin.'],
    ['Tips and waiting fees', '100% to the driver. Waiting fee R10.'],
    ['Late cancellation', 'R30 after 2 minutes, or once the driver is waiting. Driver R24, FUO R6. No fee for "I felt unsafe", or "Driver asked me to cancel" (up to 2 times in 30 days).'],
    ['No-show', 'R30 once the driver has waited 5 minutes at pickup. Same split.'],
    ['Promotions and referrals', 'FUO pays every discount; the driver is paid on the full fare. Rider always pays at least R10. Refer a friend: R50 for the friend, R50 for the inviter (amounts to be confirmed by FUO).'],
    ['Cash', 'Off by default. When on, FUO\'s 20% is taken from the driver\'s balance.'],
    ['Money handling', 'All amounts stored in whole cents in a double-entry ledger. Never floating-point.'],
]) + '<h3>7.2 Fares by class (VAT inclusive, set by admin)</h3>' + table(['Class', 'Example vehicle', 'Seats / load', 'Base', 'Per km'], [
    ['FUO Saver', 'VW Polo Vivo', '4', 'R12', 'R8.50'],
    ['Economy', 'Toyota Corolla', '4', 'R15', 'R11'],
    ['FUO Electric', 'BYD Atto 3', '4', 'R15', 'R11.50'],
    ['Premium', 'BMW 3 Series', '4', 'R25', 'R17'],
    ['Business (SUV)', 'BMW X5; 5-6 people uses a 7-seater (+25%)', '6', 'R35', 'R24'],
    ['Shuttle', 'Toyota Quantum; up to 8 people uses a Kombi (-18%)', '13', 'R30', 'R19'],
    ['Executive Shuttle', 'Mercedes-Benz V-Class', '5', 'R90', 'R27'],
    ['Drive My Car', 'The rider\'s own car', '4', 'R80', 'R14'],
    ['FUO VIP Escort', 'Escort vehicle(s)', '-', 'R2,000 per booking', 'R45 per escort vehicle'],
    ['FUO Parcel', 'Toyota Starlet', 'up to 20 kg', 'R15', 'R7'],
    ['Bike Parcel', 'Honda Ace 125', 'up to 5 kg', 'R10', 'R5'],
    ['Open Bakkie Parcel', 'Toyota Hilux', 'up to 1,000 kg', 'R40', 'R16'],
    ['Van Parcel', 'Ford Transit Custom', 'up to 1,200 kg', 'R50', 'R20'],
]) + '<p class="small">Extras: child seat R30, pet R25 (rides only). Airport trips are rounded to R5. Fares are rounded to 50 cents. Executive Shuttle and Shuttle day hire: R450 / R320 (up to 8) / R380 (9-13) per hour, R850 per overnight, 150 km a day included, 5% off 3+ days and 10% off 7+ days. Quotes are locked for 10 minutes.</p>'
+ '<h3>7.3 Safety</h3><ul>' + ''.join(f'<li>{x}</li>' for x in [
    'The PIN is 4 digits and never a palindrome. Typed backwards it still starts the trip but silently raises a duress incident.',
    'The driver does not see the destination until the PIN is entered.',
    'An SOS is saved before the app gets an answer; pressing twice never creates two incidents.',
    'Route Lock keeps the originally approved route unchanged and records every change. More than 200 m off for 30 s triggers a silent alert and an "Is everything OK?" check with 20 s to enter the PIN; no answer, Help, more than 1 km off, or both phones silent for 60 s raises a full SOS. A route deviation alone never dispatches emergency services automatically.',
    'The manual SOS button stays visible for the whole journey.',
    'Only driver positions confirmed by the server are shown to riders. Driver availability and matching progress are never simulated in the live app.',
    'FUO Women is available only to riders whose verified profile is female; the server enforces this.',
]) + '</ul><h3>7.4 Payments</h3><ul>' + ''.join(f'<li>{x}</li>' for x in [
    'Never store full card numbers, CVV codes, card PINs or banking passwords. Only gateway tokens are kept.',
    'Never expose payment gateway secret keys in the rider or driver app.',
    'Never rely only on a success message in the app: money is confirmed by the gateway (signed webhooks and server checks).',
    'Never simulate successful transactions in production. Sandbox and production are kept completely separate; live payments need explicit approval (PAYMENTS_LIVE_APPROVED).',
    'Never charge another passenger without their consent. Split-fare friends must accept and pay with their own card.',
    'A temporary hold on the estimated fare is approved by the bank before a driver is searched for; only the final fare is captured.',
]) + '</ul><h3>7.5 Service rules</h3><ul>' + ''.join(f'<li>{x}</li>' for x in [
    'VIP Escort &amp; Protection is offered only through PSIRA-licensed security companies approved by FUO, using their cleared officers and fleet vehicles.',
    'FUO Getaway must be booked at least 5 days before departure, uses shuttle categories only, and is confirmed only when fully paid and a driver has accepted. Drivers work at most 700 km and 10 hours a day.',
    'Parcels cannot be delivered without the receiver\'s drop-off code and a photo at the door.',
    'Drivers can go online only after staff approve them, their documents and their vehicle.',
]) + '</ul>')

# ---------------------------------------------------------------- 8 functional
FR = [
 ('8.1', 'Accounts, sign-in and verification', 'ACC', [
  ['Sign in and sign up with a phone number and a one-time SMS code (6 digits, 5 tries, rate limited)', 'Must', 'T', 'Works with SMS printed to a log; needs an SMS provider (Clickatell or Twilio).'],
  ['Staff sign in with password, locked for 15 minutes after 5 wrong tries; step-up codes for sensitive actions', 'Must', 'B'],
  ['Refresh tokens rotate; reuse of an old token signs the device out', 'Must', 'B'],
  ['ID and selfie verification with staff review; gender locked once verified', 'Must', 'T', 'Mock provider; Smile ID adapter written, not run.'],
  ['Profile, saved places (home, work, others) and trusted contacts', 'Must', 'B'],
  ['Light, dark or automatic appearance; Day and Night mode for drivers', 'Should', 'B'],
 ]),
 ('8.2', 'Booking and ride classes', 'BKG', [
  ['Home screen: Let\'s go bar, voice button, Special services shortcut, Holiday &amp; Getaway (coming soon), SOS', 'Must', 'B'],
  ['Set pickup (current location, search or pin on the map) and destination anywhere on the world map', 'Must', 'P', 'Native map search not yet tried on a real phone.'],
  ['Choose from 13 classes with price, arrival time and seats before booking; same-size car images', 'Must', 'B'],
  ['Group size for Business (up to 7-seat SUVs) and Shuttle (up to 13 people)', 'Must', 'B'],
  ['Up to 5 stops on one trip', 'Must', 'B'],
  ['Schedule a ride for later; trip for someone else (they receive driver, plate and PIN by SMS)', 'Must', 'B'],
  ['Airport pickups with flight tracking that moves the pickup when a flight is late', 'Should', 'T', 'Mock flight data; AeroDataBox adapter not run.'],
  ['Say the destination by voice in your own words and in many languages', 'Should', 'T', 'Built-in matcher tested; AI matcher needs an API key.'],
  ['Special requests after a driver accepts: quiet ride or happy to chat, aircon level, music (radio, news, genre)', 'Should', 'B'],
  ['Child seat and pet options', 'Should', 'B'],
  ['Change destination during a trip, re-priced with the same rules', 'Should', 'B'],
 ]),
 ('8.3', 'Special services', 'SPS', [
  ['FUO Women: women drivers for women riders; refused for male profiles with a clear message', 'Must', 'B'],
  ['FUO Assist: wheelchair and help in and out; accessibility needs shown to the driver before accepting', 'Must', 'B'],
  ['FUO Pets: pets ride for R25; guide dogs always accepted and never charged', 'Should', 'B'],
  ['Drive My Car: FUO drives the rider\'s own car home, with support partner, insurance and manual gearbox checks', 'Should', 'B', 'Insurance reference is stored only; checking it with an insurer needs an insurance partner.'],
  ['Executive Shuttle: chauffeur-driven V-Class, hourly and multi-day hire', 'Should', 'B'],
  ['FUO Getaway: holiday travel with a private driver (see 8.9)', 'Could', 'P'],
 ]),
 ('8.4', 'Dispatch and matching', 'DSP', [
  ['Offer to the nearest suitable driver first, one at a time for 15 s, widening 1.5 → 3 → 5 → 8 → 12 km', 'Must', 'B'],
  ['Respect women-only, child seat, wheelchair, escort clearance and "avoid red zones at night"', 'Must', 'B'],
  ['Driver hands a trip back: rider matched again free; that driver not asked again', 'Must', 'B'],
  ['Late driver: show minutes late; after 5 min rider may swap driver or cancel free; after 15 min FUO swaps automatically', 'Must', 'B'],
  ['Searching screen: radar around the pickup, ride, estimated fare, Cancel; no fake drivers or fake progress', 'Must', 'B'],
  ['Driver "Heading home" filter (twice a day)', 'Should', 'B'],
  ['Several escort drivers dispatched together as a convoy', 'Should', 'N', 'Price is correct for 2-3 vehicles; only one escort driver is dispatched today.'],
 ]),
 ('8.5', 'Trip experience', 'TRP', [
  ['Matched card: driver photo with approval tick, name, rating, car cut-out and plate as plain text', 'Must', 'B'],
  ['Live map following the car; "Driver arriving in N min" and "N min to destination"', 'Must', 'P', 'Flat map tested in the prototype; app map not yet run on a phone.'],
  ['Trip pass: ticket-style card with route, ride, fare, payment, driver, car, plate and PIN after accept', 'Should', 'B'],
  ['Private chat with quick replies, open 24 h after the trip and while a lost-item case is open', 'Must', 'B'],
  ['Chat translated into each reader\'s language, original shown underneath (40 languages)', 'Should', 'T', 'Stand-in translator tested; real translation needs an AI API key.'],
  ['Masked calls (numbers hidden)', 'Must', 'T', 'Twilio adapter not run.'],
  ['Read-aloud trip updates and messages; blind-rider mode', 'Should', 'P'],
  ['Rating, tip and receipt at the end', 'Must', 'B'],
  ['Cancel with a reason, fee shown before confirming', 'Must', 'B'],
 ]),
 ('8.6', 'Safety', 'SAF', [
  ['One-tap SOS on every trip screen: control room, nearest response unit, trusted contacts by SMS/WhatsApp', 'Must', 'T', 'SMS and WhatsApp in test mode; armed-response partner contract needed.'],
  ['SOS without internet: ready-made SMS to trusted contacts', 'Must', 'B'],
  ['PIN at pickup; backwards PIN = silent duress', 'Must', 'B'],
  ['Route Lock: recommended road chosen for the rider, others one tap away, change on the way, checks and escalation (rule 7.3)', 'Must', 'T', 'Real roads need a routing provider (OSRM or Google); thresholds to tune in a pilot.'],
  ['Original approved route kept; every change recorded', 'Must', 'B'],
  ['Automatic rerouting for closures and traffic', 'Should', 'N', 'Needs a live maps provider.'],
  ['Red and amber zones (two people approve each version), safe places, danger reports, demand heat map', 'Must', 'B'],
  ['Share the trip live with family and friends', 'Must', 'B'],
  ['Driver protection: driver SOS, "I feel unsafe" silent alert, rider PIN, trip audio/video recording (opt-in)', 'Must', 'B'],
  ['GPS quality: bad fixes ignored; "Driver\'s location is approximate" after 60 s', 'Must', 'B'],
  ['In-car GPS tracker for when phones are taken', 'Could', 'F', 'Hardware and installer decision.'],
 ]),
 ('8.7', 'Parcels', 'PCL', [
  ['Sending or receiving; the other person\'s name and phone required; tracking link by SMS / WhatsApp', 'Must', 'B'],
  ['Driver photographs the parcel at pickup and enters the pickup PIN; sender confirms "Yes, that\'s my parcel"', 'Must', 'B'],
  ['Drop-off code to the receiver only; photo at the door; trip cannot finish without both; 5 wrong codes = call support', 'Must', 'B'],
  ['Late-delivery watch: "Are you still OK?", incident after no answer, response unit sent 30 min past due', 'Must', 'B'],
  ['Automatic voice call to a late driver', 'Could', 'N'],
 ]),
 ('8.8', 'VIP Escort &amp; Protection', 'VIP', [
  ['Service types: VIP Vehicle Escort, Personal Protection Officer, VIP Chauffeur &amp; Protection, Executive Convoy', 'Must', 'B'],
  ['Purpose of booking and booking type: point-to-point, return, hourly (R80/officer/h), half-day (R400), full-day (R780), multi-day (R650/day, minimum 2)', 'Must', 'B'],
  ['Standard (unarmed) protection included; armed +R900 per armed officer per period, always provider-approved with a notice', 'Must', 'B'],
  ['1-4 officers priced; 5+ by custom quotation; extras quoted by the provider', 'Must', 'B'],
  ['Live price summary with VAT shown; Book now, Schedule, Request custom quotation', 'Must', 'B'],
  ['Security company registration with PSIRA number, licence expiry and certificate; FUO approves, rejects or suspends', 'Must', 'B'],
  ['Escort offered only when company, licence, officer certificate, driver confirmation and fleet vehicle are all valid', 'Must', 'B'],
  ['Automatic PSIRA register lookup and licence-expiry reminders', 'Should', 'N', 'Checked by hand from the uploaded certificate today.'],
  ['Confidential client mode', 'Should', 'B'],
 ]),
 ('8.9', 'FUO Getaway (holiday travel)', 'GWY', [
  ['Plan: pickup, destination, stopovers, dates, adults, children, bags, child seats, instructions; distance, days and nights calculated', 'Should', 'B'],
  ['Shuttle categories only (double cab bakkie, SUV/4x4, Executive Shuttle, VIP V-Class), approved per vehicle by staff', 'Should', 'B'],
  ['Pricing R7/km, R700 per driver day, R700 per accommodation night; four arrangements compared side by side', 'Should', 'B', 'Tolls, parking, standby and cancellation scale are placeholders for FUO to confirm.'],
  ['Group split payments with invites, reminders and organiser dashboard', 'Should', 'T'],
  ['Getaway screens in the mobile app and console', 'Should', 'N', 'Built in the prototype only.'],
  ['Live tracking during the holiday', 'Should', 'N'],
 ]),
 ('8.10', 'Payments, wallet and receipts', 'PAY', [
  ['Add and manage cards (Visa, Mastercard) through the gateway\'s secure form; default card; remove', 'Must', 'N', 'API done; the gateway\'s card form must be added once the gateway is chosen.'],
  ['Hold before dispatch, capture the final fare, release the rest; 3-D Secure; declines with clear messages', 'Must', 'T', 'Mock gateway; Peach / Adyen adapters written, not run.'],
  ['Retries never charge twice; signed webhooks; refunds; disputes', 'Must', 'B'],
  ['FUO Wallet, promo codes, refer-a-friend', 'Should', 'B'],
  ['Split fares with consent', 'Should', 'B'],
  ['Company accounts: policy, members, cost centres, monthly invoice', 'Should', 'B'],
  ['Receipts in app, PDF and email', 'Must', 'T', 'Email provider not connected.'],
  ['Apple Pay and Google Pay', 'Could', 'N'],
 ]),
 ('8.11', 'Drivers', 'DRV', [
  ['Driver setup: vehicle, documents (licence, PrDP, vehicle papers), photo, preferences, bank account (encrypted)', 'Must', 'B'],
  ['Go online only after approval; offers show launch-offer count ("Launch ride 3 of 20")', 'Must', 'B'],
  ['Earnings stages: pending, confirmed (48 h), available, processing, completed', 'Must', 'B'],
  ['Payouts by bank file (CSV) or API', 'Must', 'T', 'Paystack transfers not run.'],
  ['Driver network: posts, moderation, alerts', 'Could', 'B'],
  ['Hand-off to Waze or Google Maps for turn-by-turn voice', 'Should', 'P'],
 ]),
 ('8.12', 'Help, support and lost items', 'HLP', [
  ['Help tab: recent trips, message driver, lost item, fare question, talk to FUO Support, quick answers', 'Must', 'B'],
  ['Help desk queue for staff with replies, resolve and lost-item returned', 'Must', 'B'],
 ]),
 ('8.13', 'Staff web console', 'CON', [
  ['Control room: live incidents, timeline, dispatch units, resolve or false alarm', 'Must', 'B'],
  ['Drivers, documents, verifications, users, roles, help desk, risk and demand, network, company, audit log', 'Must', 'B'],
  ['Vehicle library: photo per make, model and colour; white blueprint painted in 12 colours; missing-photo list', 'Should', 'B'],
  ['Payments, Getaway and pre-registration pages', 'Should', 'N', 'API exists; console pages not built.'],
  ['Map view in the control room', 'Should', 'N'],
 ]),
 ('8.14', 'Notifications', 'NTF', [
  ['Outbox for SMS, push and WhatsApp: saved, sent, retried', 'Must', 'B'],
  ['Push notifications on phones', 'Must', 'T', 'Needs FUO\'s Expo (EAS) project.'],
  ['WhatsApp messages with approved templates', 'Should', 'F', 'Needs a Meta WhatsApp Business account.'],
 ]),
 ('8.15', 'Pre-launch website', 'WEB', [
  ['Pre-registration for drivers, riders and partners with consent, referral code, withdraw; admin counts, list, CSV, delete', 'Must', 'B'],
  ['International website (country and language addresses), promotions from a content manager, confirmation messages, bot check', 'Must', 'N', 'Brief in docs/website.'],
 ]),
]
for num, title, pre, rows in FR:
    pass
fr_html = '<p>Each requirement has an ID for tracking. Notes explain what is still needed.</p>'
for num, title, pre, rows in FR:
    fr_html += f'<h3>{num} {title}</h3>' + reqs(pre, rows)
sec('8', 'Functional requirements', fr_html)

# ---------------------------------------------------------------- 9
sec('9', 'Non-functional requirements', reqs('NFR', [
  ['Security: roles checked on the server for every request; rate limits; secrets only on the server; encrypted bank details', 'Must', 'B'],
  ['External penetration test before launch', 'Must', 'F'],
  ['Privacy (POPIA): consents, data export, account deletion, retention clean-up; ID numbers masked for staff', 'Must', 'B', 'Privacy policy, terms and information officer registration needed.'],
  ['Performance: booking p95 under 300 ms on production servers', 'Must', 'T', 'Measured p95 86 ms at 100 bookings/s on one test machine; must be re-measured on production hardware.'],
  ['Scalability: stateless API copies behind a load balancer; PostgreSQL and Redis hold shared state', 'Must', 'B'],
  ['Availability 99.9%, monitored through /health and /metrics; backups and a tested restore', 'Must', 'F'],
  ['Accessibility: screen-reader labels, large text, high contrast, 44 px touch targets; testing with blind riders', 'Must', 'P'],
  ['Languages: English complete; isiZulu, Afrikaans, Sesotho, isiXhosa drafts need native-speaker review', 'Must', 'F'],
  ['Audit: every staff action and every money movement recorded', 'Must', 'B'],
  ['Reliability: trip continues when a phone loses internet; payments retried safely', 'Must', 'B'],
  ['Mobile builds: Android APK / AAB and iOS build from the repository', 'Must', 'P', 'First Android APK crashed at launch; fix pushed, to be confirmed on a phone.'],
]))

# ---------------------------------------------------------------- 10
sec('10', 'Integrations', table(['Service', 'Purpose', 'Options in code', 'Status'], [
    ['Payment gateway', 'Card holds, captures, refunds, 3-D Secure', 'Peach, Adyen (Paystack for payouts)', tag('F')],
    ['SMS', 'Sign-in codes, SOS, tracking links', 'Clickatell, Twilio', tag('F')],
    ['Maps and routing', 'Road distance, route choices, Route Lock', 'OSRM, Google', tag('F')],
    ['ID verification', 'ID and selfie checks', 'Smile ID', tag('F')],
    ['Push notifications', 'Trip updates, alerts', 'Expo (EAS)', tag('F')],
    ['WhatsApp', 'Tracking links, SOS', 'Meta WhatsApp Business', tag('F')],
    ['Masked calls', 'Call without showing numbers', 'Twilio', tag('F')],
    ['Flight data', 'Airport pickups', 'AeroDataBox', tag('F')],
    ['Bank payouts', 'Driver payouts', 'Paystack, bank CSV', tag('T')],
    ['AI', 'Translation, voice destination matching', 'Anthropic Claude', tag('F')],
    ['File storage', 'Documents, photos, recordings', 'S3-compatible storage', tag('F')],
    ['Email', 'Receipts', 'Postmark', tag('F')],
    ['Armed response', 'SOS and Route Lock response', 'Partner to be contracted', tag('F')],
]) + '<p class="small">Every integration has an adapter written and a tested stand-in. Each needs FUO\'s account and a sandbox test before going live. In production the server refuses to start with test-mode payment, SMS or ID providers.</p>')

# ---------------------------------------------------------------- 11
sec('11', 'Data, reporting and compliance', '''<h3>Key data held</h3><ul>
<li>People: riders, drivers, staff, trusted contacts, consents. ID numbers masked; bank accounts encrypted.</li>
<li>Trips: route (original and changes), GPS trail, PIN events, chat, photos and recordings, ratings.</li>
<li>Money: double-entry ledger, holds, captures, refunds, receipts, payouts, disputes.</li>
<li>Safety: incidents, timelines, response units, hotspots, danger reports.</li>
<li>Partners: security companies, PSIRA records, fleets; corporate accounts.</li>
<li>Pre-launch sign-ups with consent version and marketing opt-in.</li>
</ul><h3>Reports</h3><ul>
<li>Finance: overview, filters, CSV export, daily/weekly/monthly, reconciliation against the gateway, suspicious-activity flags.</li>
<li>Operations: trips in 24 h, drivers online, open incidents and tickets (also on /metrics).</li>
<li>Demand by area; pre-registrations by role, country and city.</li>
</ul><h3>Compliance</h3><ul>
<li><b>POPIA</b> (South Africa), and GDPR / NDPA / Kenya DPA for future countries: privacy policy, terms, information officer, retention periods set by lawyers.</li>
<li><b>PSIRA</b>: security companies and officers licensed and checked.</li>
<li><b>Payments</b>: PCI DSS scope kept minimal by using the gateway\'s card form and tokens.</li>
<li><b>Transport</b>: drivers need a valid licence and professional driving permit (PrDP); vehicles roadworthy and insured; operating licences per city to be confirmed.</li>
<li><b>Consumer protection</b>: promotion terms, cancellation and refund terms reviewed by lawyers.</li>
</ul>''')

# ---------------------------------------------------------------- 12
sec('12', 'Assumptions, dependencies, constraints and risks', '<h3>Assumptions</h3><ul>'
    + ''.join(f'<li>{x}</li>' for x in [
        'Launch starts in South Africa (Johannesburg area first), with prices in rand.',
        'FUO will sign contracts with the providers in section 10 before launch.',
        'Drivers use their own Android or iOS smartphones with mobile data.',
        'Security companies and an armed-response partner agree to FUO\'s response process.',
    ]) + '</ul><h3>Constraints</h3><ul>' + ''.join(f'<li>{x}</li>' for x in [
        'No surge pricing; fixed prices only.',
        'The existing FUO design, colours and premium look must be kept.',
        'No competitor names in marketing or in the product.',
        'Live payments stay off until FUO approves the integration, security test and reconciliation.',
    ]) + '</ul><h3>Risks</h3>' + table(['Risk', 'Impact', 'Mitigation'], [
        ['Mobile app not yet proven on real phones', 'Launch delay', 'Test builds on a range of Android and iOS phones now; crash reporting added'],
        ['Provider contracts take longer than expected', 'Launch delay', 'Start gateway, SMS and maps contracts first; adapters are ready'],
        ['Route Lock false alarms in poor-signal areas', 'Rider annoyance, wasted response', 'Pilot to tune 200 m / 30 s / 1 km / 60 s thresholds'],
        ['Not enough drivers at launch', 'Long waits', 'Pre-registration, launch offer, driver referral'],
        ['Fraud and chargebacks', 'Financial loss', 'Holds before dispatch, decline limits, flags, step-up codes'],
        ['Regulatory change (e-hailing licensing)', 'Operating restrictions', 'Legal review per city before launch'],
        ['Safety incident handled poorly', 'Reputation', 'Contracted response partner, control room training, clear escalation'],
        ['Translations wrong or offensive', 'Reputation', 'Native-speaker review before release'],
    ]))

# ---------------------------------------------------------------- 13
sec('13', 'Delivery plan and launch readiness', table(['Phase', 'Focus', 'Exit criteria'], [
    ['1. Foundation (done)', 'Server, database, prototype, app (web build), console, tests', '316 tests pass; prototype and console checked'],
    ['2. Devices and providers', 'Real phone testing; gateway, SMS, maps, KYC, push sandboxes', 'Apps run on phones; each provider passes its sandbox test'],
    ['3. Pilot', 'Small group of drivers and riders in one area', 'Thresholds tuned; no critical defects; reconciliation clean'],
    ['4. Launch', 'App stores, website, marketing', 'Checklist below complete; sign-off'],
    ['5. Grow', 'Getaway in the app, convoy dispatch, more cities and countries', 'Per feature'],
]) + '<h3>Launch checklist</h3>' + table(['Item', 'Status'], [
    ['Production settings (server refuses development values)', tag('F')],
    ['Payment gateway contract, sandbox test, reconciliation, live test, card form in app, then live approval', tag('F')],
    ['SMS provider account and test', tag('F')],
    ['Routing provider and price check on 50 real routes', tag('F')],
    ['ID-check provider sandbox test', tag('F')],
    ['Twilio, WhatsApp, flight data and payout sandbox tests', tag('F')],
    ['Expo project and push test on real phones', tag('F')],
    ['Apps tested on real Android and iOS phones', tag('P')],
    ['Armed-response partner contract and integration', tag('F')],
    ['Pen test, production load test, backup restore test', tag('F')],
    ['POPIA documents and legal review of driver terms', tag('F')],
    ['Native-speaker review of translations', tag('F')],
    ['Launch website built and live', tag('N')],
    ['App store accounts and signing', tag('F')],
]))

# ---------------------------------------------------------------- 14
sec('14', 'Open questions for FUO', table(['#', 'Question', 'Why it matters'], [
    ['Q1', 'Which payment gateway (Peach or Adyen) and which bank for payouts?', 'Blocks real payments and the card form in the app'],
    ['Q2', 'Launch cities, dates and first countries after South Africa?', 'Drives driver recruitment, legal review and currencies'],
    ['Q3', 'Website domain (fuo.com?) and the registration email and phone number', 'Website, video end card, app store listings'],
    ['Q4', 'Company legal name, registration number and information officer', 'Privacy policy, terms, invoices'],
    ['Q5', 'Confirm referral and promotion amounts (R50 / R50) and who may create promo codes', 'Marketing budget'],
    ['Q6', 'Confirm Getaway placeholders: tolls, parking, standby fee, cancellation scale', 'Getaway pricing'],
    ['Q7', 'Confirm VIP pricing choices (officers not charged per head on point-to-point; armed surcharge per booking period)', 'VIP pricing'],
    ['Q8', 'In-car GPS trackers: yes or no?', 'Route Lock when phones are taken'],
    ['Q9', 'Armed-response and insurance partners', 'SOS response; Drive My Car cover'],
    ['Q10', 'Rights to the demo car photos, or replacements', 'Vehicle library'],
]))

# ---------------------------------------------------------------- 15
sec('15', 'Glossary', table(['Term', 'Meaning'], [
    ['Hold (pre-authorisation)', 'A temporary reservation of the estimated fare on a card, released or captured later'],
    ['Capture', 'Taking the final fare from the hold'],
    ['PIN / duress PIN', 'The 4-digit code that starts a trip; typed backwards it silently raises an alarm'],
    ['Route Lock', 'Watching the car against the agreed road, with checks and escalation'],
    ['Red / amber zone', 'Areas marked as higher risk, versioned and approved by two people'],
    ['PSIRA', 'Private Security Industry Regulatory Authority (South Africa)'],
    ['PrDP', 'Professional Driving Permit'],
    ['POPIA', 'Protection of Personal Information Act (South Africa)'],
    ['Step-up code', 'An extra one-time code staff must enter for sensitive actions'],
    ['Control room', 'FUO staff who watch and respond to incidents'],
    ['Blueprint', 'A white car photo the console paints into 12 colours as a colour preview'],
]))

# ---------------------------------------------------------------- 16
sec('16', 'Approval and sign-off', '<p>By signing, each approver confirms this BRD reflects the business requirements for FUO\'s launch, subject to the open questions in section 14.</p>' + table(['Role', 'Name', 'Signature', 'Date'], [
    ['Founder / Owner, Intellik Africa', '', '', ''], ['Head of Operations', '', '', ''], ['Head of Technology', '', '', ''],
    ['Finance', '', '', ''], ['Legal / Compliance', '', '', ''], ['Safety and Security', '', '', ''],
], 'sign'))

# ---------------------------------------------------------------- assemble
toc = ''.join(f'<li><span>{n}</span>{t}</li>' for n, t, _ in S)
body = ''.join(f'<section id="s{n}"><h2><span class="n">{n}</span>{t}</h2>{b}</section>' for n, t, b in S)
CSS = '''
@page{size:A4;margin:16mm 15mm 18mm}
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font:10.2pt/1.5 Inter,system-ui,sans-serif;color:#25221B;margin:0}
.logo{height:34px;color:#25221B}
h2{font-size:19pt;letter-spacing:-.02em;margin:0 0 12px;padding-bottom:8px;border-bottom:2px solid #B08D4A;display:flex;gap:12px;align-items:baseline}
h2 .n{color:#B08D4A}
h3{font-size:12pt;margin:18px 0 8px;break-after:avoid;page-break-after:avoid}
section{break-before:page}
p{margin:0 0 9px}
.lead{font-size:12pt}
ul{margin:4px 0 10px;padding-left:18px}li{margin-bottom:4px}
.small{font-size:8.6pt;color:#6A6555}
table{width:100%;border-collapse:collapse;margin:6px 0 12px;font-size:9pt}
th{background:#25221B;color:#F4EFE3;text-align:left;font-weight:600;padding:6px 8px}
td{padding:6px 8px;border-bottom:1px solid #E2DDD0;vertical-align:top}
tr{break-inside:avoid}
tbody tr:nth-child(even) td{background:#FAF8F3}
td.id{font-family:ui-monospace,Menlo,monospace;font-size:8.2pt;color:#6A6555;white-space:nowrap}
.note{font-size:8.2pt;color:#6A6555;margin-top:2px}
td.pri{font-weight:600}td.pri.must{color:#8A3B2C}td.pri.should{color:#78725A}td.pri.could{color:#9A9480}
.st{display:inline-block;font-size:7.8pt;font-weight:700;padding:2px 7px;border-radius:99px;white-space:nowrap}
.st.b{background:#DDEFE3;color:#0E6B47}.st.t{background:#F6EBD3;color:#8A5B00}.st.p{background:#E5EAF3;color:#2F4C7A}
.st.n{background:#F3E1DC;color:#8A3B2C}.st.f{background:#EEE9DD;color:#5E5844}.st.d{background:#EEE;color:#555}
table.cmp td:first-child{color:#7A7464}table.cmp td:last-child{font-weight:500}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:14px 0}
.kpis div{border:1px solid #E2DDD0;border-radius:12px;padding:12px;background:#FAF8F3}
.kpis b{display:block;font-size:22pt;color:#B08D4A;letter-spacing:-.02em}
.kpis span{font-size:8.6pt;color:#5E5844}
.two{display:grid;grid-template-columns:1fr 1fr;gap:22px}
table.sign td{height:34px}
.cover{height:262mm;display:flex;flex-direction:column;justify-content:space-between;background:#25221B;color:#F1EDE2;margin:-16mm -15mm 0;padding:28mm 22mm 22mm}
.cover .logo{height:64px;color:#78725A}
.cover h1{font-size:34pt;line-height:1.05;letter-spacing:-.03em;margin:26mm 0 8px;color:#fff}
.cover .sub{font-size:14pt;color:#D9BE86}
.cover table{color:#E9E4D6;font-size:10pt;margin-top:12mm}
.cover td{border-bottom:1px solid #3e392e;background:transparent!important}
.cover td:first-child{color:#B5AD8B;width:34%}
.cover .by{display:flex;align-items:center;gap:12px;font-size:9pt;color:#B5AD8B}
.cover .by img{height:40px;background:#fff;border-radius:8px;padding:3px 8px}
.toc ol{list-style:none;padding:0;columns:1;font-size:11pt}
.toc li{display:flex;gap:14px;padding:7px 0;border-bottom:1px dotted #D8D2C3}
.toc li span{color:#B08D4A;font-weight:700;width:28px}
'''
doc = f'''<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>FUO Business Requirements Document</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet"><style>{CSS}</style></head><body>
<div class="cover"><div>{LOGO}<h1>Business Requirements Document</h1><div class="sub">FUO e-hailing and mobility platform</div>
<table><tr><td>Version</td><td>1.0 draft</td></tr><tr><td>Date</td><td>16 December 2026</td></tr><tr><td>Status</td><td>For review and sign-off</td></tr><tr><td>Classification</td><td>Confidential</td></tr></table></div>
<div class="by"><img src="ia-logo.png" alt="Intellik Africa"><span>Proudly by Intellik Africa</span></div></div>
<section class="toc"><h2>Contents</h2><ol>{toc}</ol></section>
{body}</body></html>'''
open('/home/user/fuo-brd/FUO_BRD.html', 'w').write(doc)
print('ok', len(doc))
