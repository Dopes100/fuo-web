/**
 * Fills in the email designs in apps/api/emails. Each email is two files: <name>.html and its plain-text version <name>.txt.
 *   {{name}}                   a value: escaped in the HTML, as typed in the plain text
 *   {{#name}}...{{/name}}      kept only when the value is set
 *   {{^name}}...{{/name}}      kept only when it is not
 * A value the design asks for but nobody gave is an error, so a half-filled email is never sent.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** apps/api/emails, both from src/ (development) and from dist/ (built). */
export const EMAILS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../emails');

const ENTITY: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ENTITY[c]!);

const SECTION = /\{\{([#^])(\w+)\}\}((?:(?!\{\{[#^]\2\}\})[\s\S])*?)\{\{\/\2\}\}/g;

function fill(design: string, values: Record<string, string>, escape: (s: string) => string) {
  let out = design;
  for (let before = ''; before !== out;) {      // sections can sit inside sections
    before = out;
    out = out.replace(SECTION, (_, kind: string, name: string, body: string) => (!!values[name] === (kind === '#') ? body : ''));
  }
  return out.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    const v = values[name];
    if (v === undefined) throw new Error(`Email design: no value for {{${name}}}`);
    return escape(v);
  });
}

/** Reads the two files once, when the server starts, so a missing file is noticed then. */
export function emailTemplate(name: string) {
  const [html, text] = ['html', 'txt'].map((ext) => readFileSync(path.join(EMAILS_DIR, `${name}.${ext}`), 'utf8')) as [string, string];
  return (values: Record<string, string>) => ({ html: fill(html, values, escapeHtml), text: fill(text, values, (s) => s).replace(/\n{3,}/g, '\n\n') });
}
