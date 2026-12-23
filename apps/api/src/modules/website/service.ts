/**
 * Public website: "Contact us" messages and the FUO Assistant.
 * The assistant answers from FUO's published facts only. With AI switched on (AI_PROVIDER=anthropic) Claude writes the answer;
 * otherwise, or if the model declines, a built-in answer for the closest topic is returned. Conversations are not stored.
 */
import type { AuthUser, Ctx } from '../../context.js';
import { audit } from '../../lib/audit.js';
import { notFound } from '../../lib/errors.js';

/** What the assistant may say. Keep it in step with the website. */
export const FACTS = [
  'FUO is a cashless ride-hailing and delivery app. It was registered in 2024 and is launching soon, starting in South Africa and Zimbabwe, then more of Africa and Europe.',
  'Every fare is paid by card in the app. FUO never takes cash. Riders see the price before booking and get a receipt after each trip.',
  'Ride classes: FUO Saver (VW Polo Vivo or similar, 4 seats), Economy (Toyota Corolla or similar, 4 seats), Premium (Mercedes-Benz C-Class or similar, 4 seats), Executive Shuttle (Mercedes-Benz V-Class or similar, up to 5 passengers, with a professional chauffeur, also for day hire).',
  'Chauffeur services: Executive and Shuttle (a professional chauffeur for airport runs, meetings, events and groups of up to five, by the trip or multi-day hire; riders can add a flight so the pickup is planned around it); Drive My Car (a checked FUO driver drives you home in your own car while a support car follows and then takes the driver back); VIP Escort (a chauffeur with protection officers provided only by PSIRA-licensed security companies that FUO has checked; the rider chooses a package and number of officers; escorts keep to the rules of the road, with no blue lights and no stopping traffic).',
  'App: light and dark mode (follows the phone or the rider chooses); riders can say where they are going in their own words and chat with their driver in any language, translated both ways; live tracking of the driver on the map and a live link for family; SOS on every trip screen; larger text, read-aloud messages and spoken trip updates for riders who need them.',
  'Sign-in: with Google, Apple, or a phone number or email and a one-time code.',
  'Partners: FUO works with PSIRA-licensed security companies (VIP Escort), fleet owners and businesses; they should use the Contact us form and choose Partnerships and fleets.',
  'Special services: FUO Women (women passengers matched only with approved women drivers, subject to driver availability; riders confirm their details in the app first), Drive My Car (a driver for your own car), VIP Escort (protection from registered security companies), FUO Assist (extra help for riders who need it), Pets, Parcels (send and receive, tracked to the door).',
  'Safety: riders see the driver name, photo, rating, car and plate before pickup; a trip PIN at pickup so only the right driver can start the trip; a trip pass with route, fare and driver checks; Route Lock keeps the rider on the approved route and the app checks in with them if the car leaves it; a silent alert by giving the trip PIN backwards; private calls and chat without sharing numbers; one-tap SOS; trip sharing with trusted contacts.',
  'Drivers: keep 90% of each fare on their first 20 rides, then 80%. Tips and waiting fees are 100% theirs. They need a driver\'s licence, a professional driving permit (PrDP in South Africa) and a roadworthy car, and can take trips only once their application is approved.',
  'The app will be on the App Store and Google Play at launch. People can pre-register on the website to hear first. After they send the form, FUO emails them a link: they are on the list once they press "Verify my email" in that email. The link works for 24 hours. If the email is not there, they should look in their spam or junk folder, or press "Send it again" on the website.',
  'Founding Riders offer: the first 1,000 riders who verify their ID in the FUO app get R150 promotional credit in their FUO Wallet, locked. It unlocks automatically after 25 paid rides of R50 or more each, all within 60 days of joining, and can then be used on FUO rides for 60 days. One reward per person. It has no cash value: it cannot be withdrawn, transferred or exchanged for cash. Drivers are paid their normal earnings; FUO pays for the credit. Pre-registering on the website does not reserve a place: places go to the first 1,000 riders who verify their ID in the app. The full rules are on the website.',
  'For anything about a specific account, trip or payment, people should use the Contact us form on the website; staff reply by email or phone.',
];

/** iPhone 18 Pro pre-registration draw on the website. Keep DRAW_ON and DRAW_CLOSE in step with apps/website/index.html. */
export const DRAW_ON = true;
export const DRAW_CLOSE = new Date('2027-01-31T23:59:59+02:00');
export const drawOpen = (now = new Date()) => DRAW_ON && now.getTime() <= DRAW_CLOSE.getTime();
const DRAW_FACT = 'iPhone 18 Pro draw, open until 31 January 2027 at 23:59 South African time: for people aged 18 or older in South Africa or Zimbabwe. To enter, do five steps before the closing time: 1. pre-register free on the website, as a rider or a driver, with a South African (+27) or Zimbabwean (+263) mobile number, and verify your email address with the link FUO emails you; 2. follow FUO\u2019s official Instagram page; 3. like the iPhone 18 Pro reel on it; 4. comment \u201cMY FUO\u201d on the reel; 5. tag at least 5 friends in the comments. Pre-registering alone is not an entry. One iPhone 18 Pro goes to a rider and one to a driver, drawn at random by 7 February 2027 under the oversight of an independent attorney or auditor. Winners are contacted by phone. Pre-registering again does not add entries. Apple is not a participant in or sponsor of the draw, and it is not sponsored, endorsed or administered by Instagram. The full rules are on the website.';
const DRAW_TOPIC: [RegExp, string] = [/\b(win|wins|winner|winners|winning|prize|prizes|draw|competition|giveaway|lucky)\b|iphone ?18|18 ?pro/i, 'To enter the draw for an iPhone 18 Pro, do these five steps by 31 January 2027: pre-register free on this page, as a rider or a driver, and verify your email; follow our official FUO Instagram page; like the iPhone 18 Pro reel; comment \u201cMY FUO\u201d on it; and tag at least 5 friends in the comments. One goes to a rider and one to a driver, drawn at random by 7 February 2027. It\u2019s for people aged 18 and over in South Africa and Zimbabwe. The rules are in the iPhone draw section.'];

const systemPrompt = (now = new Date()) => `You are FUO Assistant on FUO's public website. Answer in two to four short sentences, in the language the person writes in. ` +
  `Use only these facts; if the answer is not in them, say you don't know and suggest the Contact us form. Never invent prices, dates, ` +
  `phone numbers, email addresses, cities or features. Never name other ride-hailing companies. Never ask for card numbers, passwords or ID numbers.\n\nFacts:\n- ` + [...FACTS, ...(drawOpen(now) ? [DRAW_FACT] : [])].join('\n- ');

const TOPICS: [RegExp, string][] = [
  [/^(?!.*driv).*(\br ?150\b|150 ?rand|founding|reward|first 1,?000)/i, 'The first 1,000 riders who verify their ID in the FUO app get R150 in their FUO Wallet, locked. It unlocks after 25 paid rides of R50 or more within 60 days, and you can then use it on FUO rides for 60 days. It has no cash value. Pre-register on this page and we\'ll message you when the app opens.'],
  [/escort|bodyguard|body guard|protect|vip|security compan/i, 'VIP Escort gives you a chauffeur with protection officers, provided only by PSIRA-licensed security companies that FUO has checked. You choose a package and how many officers you need, and the escort keeps to the rules of the road.'],
  [/drive my car|my own car|my car|drunk|drink/i, 'With Drive My Car, a checked FUO driver takes you home in your own car. A support car follows and takes the driver back afterwards.'],
  [/chauffeur|airport|flight|shuttle|executive|multi.?day|day hire/i, 'Executive and Shuttle gives you a professional chauffeur for airport runs, meetings, events and groups of up to five, by the trip or for several days. You can add your flight so the pickup is planned around it.'],
  [/sign ?in|log ?in|google|apple|account|password|sign ?up|register/i, 'You can sign in with Google, Apple, or your phone number or email with a one-time code. To hear when the app is live, pre-register at the top of this page.'],
  [/partner|fleet|business|corporate|company account/i, 'We work with PSIRA-licensed security companies, fleet owners and businesses. Use the Contact us form on this page and choose Partnerships and fleets.'],
  [/language|translat|speak|zulu|xhosa|shona|sotho|afrikaans|french|portuguese|english/i, 'FUO speaks your language: say where you\u2019re going in your own words, and chat with your driver in any language, translated both ways.'],
  [/dark|night mode|light mode|theme/i, 'The FUO app has light and dark mode. It follows your phone\u2019s setting, or you can choose.'],
  [/track|live|follow|where is my/i, 'You can watch your driver arrive live on the map, and send family a live link to follow your trip.'],
  [/cash|card|pay|payment|wallet|receipt/i, 'FUO is cashless: every fare is paid by card in the app, and you get a receipt after each trip. You see the price before you book.'],
  [/women|woman|female|lady|ladies/i, 'FUO Women matches women passengers only with approved women drivers, subject to driver availability. You confirm your details in the app before booking it.'],
  [/driv(e|er|ing)|earn|commission|keep|prdp|licen[cs]e|join/i, 'Drivers keep 90% of each fare on their first 20 rides, then 80%, and 100% of tips and waiting fees. You need a driver\'s licence, a PrDP and a roadworthy car; you can take trips once your application is approved. Pre-register on this page to hear first.'],
  [/safe|sos|pin|route|lock|emergenc|danger|crime/i, 'You see your driver, car and plate before pickup, share a PIN so only the right driver starts the trip, and Route Lock keeps you on your approved route and checks in with you if the car leaves it. SOS is one tap away, and you can share your trip with family.'],
  [/price|cost|fare|how much|cheap/i, 'Prices depend on the city, distance and ride class, and the app shows the fare before you book.'],
  [/class|car|saver|economy|premium|executive|v-class|shuttle|corolla|mercedes/i, 'Choose FUO Saver, Economy, Premium (Mercedes-Benz C-Class or similar) or Executive Shuttle (Mercedes-Benz V-Class or similar, up to 5 passengers).'],
  [/launch|when|where|country|countr|city|cities|zimbabwe|south africa|europe|available/i, 'FUO is launching soon, starting in South Africa and Zimbabwe, then more of Africa and Europe. Pre-register on this page and we\'ll message you on launch day.'],
  [/app|download|iphone|android|store|play/i, 'The FUO app will be on the App Store and Google Play at launch. Pre-register on this page and we\'ll send you the link.'],
  [/parcel|deliver|courier|send/i, 'FUO Parcels lets you send and receive parcels, tracked to the door.'],
  [/pet|dog|cat/i, 'With FUO Pets your pet is welcome on the ride.'],
  [/about|who|registered|company|founded/i, 'FUO was registered in 2024. Our goal is safe, cashless rides, starting in South Africa and Zimbabwe and growing across Africa and into Europe.'],
  [/contact|help|support|email|phone|call|account|refund|complain|lost/i, 'For anything about your account, a trip or a payment, please use the Contact us form on this page and our team will get back to you.'],
];
export function rulesAnswer(text: string, now = new Date()) {
  const topics = drawOpen(now) ? [TOPICS[0], DRAW_TOPIC, ...TOPICS.slice(1)] : TOPICS;
  for (const [re, a] of topics) if (re.test(text)) return a;
  return 'I can help with rides, safety, payments, FUO Women, driving with FUO and our launch. For anything else, please use the Contact us form on this page.';
}

export async function assistant(ctx: Ctx, messages: { role: 'user' | 'assistant'; text: string }[]) {
  const last = [...messages].reverse().find((m) => m.role === 'user')?.text ?? '';
  const ai = ctx.ai.name === 'anthropic' ? await ctx.ai.chat(systemPrompt(), messages.slice(-10)) : null;
  const source = ai ? 'anthropic' : 'rules';
  await ctx.db.query(`INSERT INTO website_assistant_usage (day, source, count) VALUES (current_date, $1, 1)
    ON CONFLICT (day, source) DO UPDATE SET count = website_assistant_usage.count + 1`, [source]);
  return { reply: ai ?? rulesAnswer(last), source };
}

export interface ContactIn { name: string; email?: string | null; phone?: string | null; topic: string; message: string; locale?: string; website?: string }
export async function contact(ctx: Ctx, b: ContactIn) {
  if (b.website) return { ok: true };   // honeypot: bots fill the hidden field
  await ctx.db.query(`INSERT INTO website_messages (name, email, phone, topic, message, locale) VALUES ($1,$2,$3,$4,$5,$6)`,
    [b.name, b.email ?? null, b.phone ?? null, b.topic, b.message, b.locale ?? null]);
  return { ok: true };
}

export async function list(ctx: Ctx, user: AuthUser, q: { status?: string; limit: number; offset: number }) {
  const r = await ctx.db.query(`SELECT id, name, email, phone, topic, message, locale, status, created_at, count(*) OVER() AS total
    FROM website_messages WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [q.status ?? null, q.limit, q.offset]);
  await audit(ctx.db, user, 'website.messages.view', 'website_message', undefined, { count: r.rowCount });
  return { total: Number(r.rows[0]?.total ?? 0), items: r.rows.map(({ total, ...x }) => x) };
}

export async function setStatus(ctx: Ctx, user: AuthUser, id: string, status: string) {
  const r = await ctx.db.query('UPDATE website_messages SET status = $2, updated_at = now() WHERE id = $1 RETURNING id', [id, status]);
  if (!r.rowCount) throw notFound('Message');
  await audit(ctx.db, user, 'website.messages.status', 'website_message', id, { status });
  return { ok: true };
}
