/**
 * Live check of FUO's other languages against the real Claude API. Run it once on a new server, after setting
 * AI_PROVIDER=anthropic and ANTHROPIC_API_KEY:
 *   node apps/api/dist/tools/check-ai.js                        (or: npx tsx apps/api/src/tools/check-ai.ts)
 *   docker compose exec api node apps/api/dist/tools/check-ai.js
 * It says five destinations in five languages and translates two chat messages, prints what FUO understood and how
 * long each took, and exits with 1 if any answer came from the built-in rules instead of Claude (no key, a wrong key,
 * no internet access to api.anthropic.com, or a decline). It sends only these fixed test sentences, no rider data.
 */
import '../env.js';
import { loadConfig } from '../config.js';
import { ClaudeAi } from '../providers/ai.js';

const SAID: [lang: string, text: string, want: RegExp][] = [
  ['isiZulu', 'Ngicela ungiyise esikhumulweni sezindiza sase-OR Tambo', /tambo|airport/i],
  ['Shona', 'Ndoda kuenda kuSandton City mangwana na8 mangwanani', /sandton/i],
  ['Chinese', '请带我去罗斯班克购物中心', /rosebank/i],
  ['Afrikaans', 'Neem my asseblief na Melrose Arch', /melrose/i],
  ['Portuguese', 'Leve-me ao Mall of Africa, por favor', /mall of africa/i],
];
const CHAT: [what: string, text: string, to: string][] = [
  ['Shona to English', 'Ndiri pagedhi, ndakapfeka hembe tsvuku', 'en'],
  ['English to isiZulu', 'I am at the main entrance, next to the pharmacy', 'zu'],
];
const CLASSES = [{ key: 'saver', name: 'FUO Saver' }, { key: 'economy', name: 'Economy' }, { key: 'premium', name: 'Premium' }];

async function main() {
  const cfg = loadConfig();
  if (cfg.AI_PROVIDER !== 'anthropic') {
    console.error('AI_PROVIDER is "none", so FUO understands English only. Set AI_PROVIDER=anthropic and ANTHROPIC_API_KEY, restart the API, then run this again.');
    process.exit(1);
  }
  const ai = new ClaudeAi(cfg.AI_MODEL);
  let failed = 0;
  console.log(`FUO language check with ${cfg.AI_MODEL}\n`);
  for (const [lang, text, want] of SAID) {
    const t0 = Date.now();
    const r = await ai.parseRequest(text, CLASSES);
    const ok = r.source === 'anthropic' && want.test(r.destination ?? '');
    if (!ok) failed++;
    const when = r.when.kind === 'at' ? `, ${r.when.day} at ${r.when.time}` : '';
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${lang.padEnd(11)} "${text}"\n      understood: ${r.destination ?? '(no destination)'}${when}   [${r.source === 'anthropic' ? 'Claude' : 'built-in rules'}, ${Date.now() - t0} ms]`);
  }
  for (const [what, text, to] of CHAT) {
    const t0 = Date.now();
    const r = await ai.translate(text, to);
    const ok = r.translated && r.provider === 'anthropic';
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${what.padEnd(18)} "${text}"\n      translated: "${r.text}"   [${r.provider === 'anthropic' ? 'Claude' : 'not translated'}, ${Date.now() - t0} ms]`);
  }
  console.log(failed
    ? `\n${failed} of ${SAID.length + CHAT.length} checks failed. If every line says "built-in rules" or "not translated", the key is missing or wrong, the account has no credit, or this server cannot reach api.anthropic.com.`
    : `\nAll ${SAID.length + CHAT.length} language checks passed: FUO understands other languages.`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
