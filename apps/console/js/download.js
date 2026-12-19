// "Get the FUO app": Android APK, Google Play and the App Store.
// Links come from config.js (window.FUO_APP_LINKS). An empty link is shown as
// "Coming soon" instead of a broken button, so nothing 404s before release.
import { html, raw, ic } from './ui.js';

// The Apple logo reads as an apple only when filled, so it is drawn here
// instead of going through ic() (which strokes every path).
const APPLE = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" stroke="none" d="M17.05 12.54c-.03-2.8 2.29-4.15 2.39-4.21-1.3-1.9-3.33-2.16-4.05-2.19-1.72-.17-3.36 1.01-4.24 1.01-.87 0-2.22-.99-3.65-.96-1.88.03-3.61 1.09-4.58 2.77-1.95 3.39-.5 8.4 1.4 11.15.93 1.34 2.04 2.85 3.49 2.8 1.4-.06 1.93-.9 3.62-.9 1.69 0 2.17.9 3.65.87 1.51-.03 2.46-1.36 3.38-2.71 1.07-1.56 1.51-3.07 1.53-3.15-.03-.01-2.94-1.13-2.97-4.47zM14.28 4.16c.77-.94 1.29-2.24 1.15-3.53-1.11.04-2.45.74-3.25 1.67-.72.83-1.35 2.15-1.18 3.42 1.24.1 2.5-.63 3.28-1.56z"/></svg>';

const links = () => (typeof window !== 'undefined' && window.FUO_APP_LINKS) || {};

const ITEMS = [
  { key: 'apk', label: 'Android APK', sub: 'Install file for Android', icon: () => ic('android') },
  { key: 'play', label: 'Google Play', sub: 'Android phones and tablets', icon: () => ic('play') },
  { key: 'apple', label: 'App Store', sub: 'iPhone and iPad', icon: () => raw(APPLE) },
];

function item(it) {
  const href = links()[it.key];
  const body = html`<span class="si">${it.icon()}</span><span class="sl"><b>${it.label}</b><span>${it.sub}</span></span>`;
  return href
    ? html`<a class="storebtn" href="${href}" target="_blank" rel="noopener noreferrer">${body}</a>`
    : html`<span class="storebtn off" aria-disabled="true">${body}<span class="soon">Coming soon</span></span>`;
}

/** Full panel, for the sign-in page (the console's public entry). */
export const appDownloadPanel = () => html`<section class="getapp" aria-label="Get the FUO app">
  <p class="ga-title">Get the FUO app</p>
  <div class="stores">${ITEMS.map(item)}</div>
</section>`;

/** Compact icon row, for the top bar once signed in. */
export const appDownloadCompact = () => html`<nav class="getapp-mini" aria-label="Download the FUO app">${ITEMS.map((it) => {
  const href = links()[it.key];
  const label = href ? `Download FUO: ${it.label}` : `FUO for ${it.label} (coming soon)`;
  return href
    ? html`<a href="${href}" target="_blank" rel="noopener noreferrer" aria-label="${label}" title="${label}">${it.icon()}</a>`
    : html`<span role="img" aria-label="${label}" title="${label}">${it.icon()}</span>`;
})}</nav>`;
