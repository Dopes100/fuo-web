/**
 * App text in the five languages the API supports (users.locale: en, zu, af, st, xh).
 *
 * IMPORTANT: only English is final. The isiZulu, Afrikaans, Sesotho and isiXhosa strings are DRAFTS written
 * without a native speaker. Have each one checked by a fluent speaker before release (see docs/STATUS.md).
 * Any key missing in a language falls back to English.
 */
import { useSession } from './session';

export type Locale = 'en' | 'zu' | 'af' | 'st' | 'xh';
export const LANGUAGES: { code: Locale; name: string }[] = [
  { code: 'en', name: 'English' }, { code: 'zu', name: 'isiZulu' }, { code: 'af', name: 'Afrikaans' }, { code: 'st', name: 'Sesotho' }, { code: 'xh', name: 'isiXhosa' },
];

const en = {
  'tab.ride': 'Ride', 'tab.drive': 'Drive', 'tab.safety': 'Safety', 'tab.account': 'Account',
  'ride.whereTo': 'Where to?', 'ride.pickup': 'Pickup', 'ride.destination': 'Destination', 'ride.addStop': 'Add a stop',
  'ride.later': 'Schedule', 'ride.forSomeone': 'For someone else', 'ride.split': 'Split the fare', 'ride.company': 'Company account',
  'sos.hold': 'HOLD FOR SOS', 'sos.coming': 'Help is coming',
  'help.title': 'Help', 'help.new': 'Ask for help', 'lost.title': 'I left something in the car',
  'verify.title': 'Verify your identity', 'places.title': 'Saved places', 'contacts.title': 'Trusted contacts',
  'chat.placeholder': 'Message your driver', 'call.driver': 'Call through FUO',
  'common.save': 'Save', 'common.cancel': 'Cancel', 'common.done': 'Done',
};
type Key = keyof typeof en;

// DRAFT translations — native-speaker review required before release.
const zu: Partial<Record<Key, string>> = {
  'tab.ride': 'Gibela', 'tab.drive': 'Shayela', 'tab.safety': 'Ukuphepha', 'tab.account': 'I-akhawunti',
  'ride.whereTo': 'Uyaphi?', 'ride.pickup': 'Lapho uthathwa khona', 'ride.destination': 'Lapho uya khona', 'ride.addStop': 'Engeza isitobhi',
  'sos.hold': 'BAMBA UKUZE UTHOLE USIZO', 'sos.coming': 'Usizo luyeza', 'help.title': 'Usizo', 'common.save': 'Londoloza', 'common.cancel': 'Khansela', 'common.done': 'Kuqediwe',
};
const af: Partial<Record<Key, string>> = {
  'tab.ride': 'Ry', 'tab.drive': 'Bestuur', 'tab.safety': 'Veiligheid', 'tab.account': 'Rekening',
  'ride.whereTo': 'Waarheen?', 'ride.pickup': 'Oplaaipunt', 'ride.destination': 'Bestemming', 'ride.addStop': 'Voeg ’n stop by',
  'ride.later': 'Skeduleer', 'ride.forSomeone': 'Vir iemand anders', 'ride.split': 'Deel die rit', 'ride.company': 'Maatskappyrekening',
  'sos.hold': 'HOU VIR SOS', 'sos.coming': 'Hulp is op pad', 'help.title': 'Hulp', 'help.new': 'Vra vir hulp', 'lost.title': 'Ek het iets in die motor gelos',
  'verify.title': 'Bevestig jou identiteit', 'places.title': 'Gestoorde plekke', 'contacts.title': 'Vertroude kontakte',
  'chat.placeholder': 'Stuur ’n boodskap aan jou bestuurder', 'call.driver': 'Bel deur FUO', 'common.save': 'Stoor', 'common.cancel': 'Kanselleer', 'common.done': 'Klaar',
};
const st: Partial<Record<Key, string>> = {
  'tab.ride': 'Palama', 'tab.drive': 'Kganna', 'tab.safety': 'Polokeho', 'tab.account': 'Akhaonto',
  'ride.whereTo': 'O ya kae?', 'sos.coming': 'Thuso e a tla', 'help.title': 'Thuso', 'common.save': 'Boloka', 'common.cancel': 'Hlakola',
};
const xh: Partial<Record<Key, string>> = {
  'tab.ride': 'Khwela', 'tab.drive': 'Qhuba', 'tab.safety': 'Ukhuseleko', 'tab.account': 'iAkhawunti',
  'ride.whereTo': 'Uya phi?', 'sos.coming': 'Uncedo luyeza', 'help.title': 'Uncedo', 'common.save': 'Gcina', 'common.cancel': 'Rhoxisa',
};
const tables: Record<Locale, Partial<Record<Key, string>>> = { en, zu, af, st, xh };

export function translate(locale: string | undefined, key: Key): string {
  return tables[(locale as Locale) ?? 'en']?.[key] ?? en[key];
}
export function useT() {
  const { me } = useSession();
  return (key: Key) => translate(me?.locale, key);
}
