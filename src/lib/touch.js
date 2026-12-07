/**
 * touch.js — a long press on a control is not a request for the browser's menu.
 *
 * Held on a link, Android opens "Open in new tab / Copy link address /
 * Download link"; held on a button or an icon it starts selecting the word
 * under the finger. In an app installed to the home screen both read as
 * the app breaking. So a long press that lands on a control gives up the
 * browser's menu. Text that is meant to be read or edited keeps it: fields,
 * the editors, anything the finger already has selected.
 *
 * The mouse is untouched — right click is still the browser's everywhere.
 */

const CONTROL = [
  'a[href]',
  'button',
  'label',
  'summary',
  'img',
  'svg',
  '[role="button"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="img"]',
  '[tabindex]',
].join(',');

const TEXT = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], .cm-editor';

let lastType = 'mouse';
window.addEventListener('pointerdown', (e) => { lastType = e.pointerType; }, { passive: true, capture: true });

window.addEventListener('contextmenu', (e) => {
  const type = e.pointerType || lastType;
  if (type === 'mouse' || e.defaultPrevented) return;
  const t = e.target;
  if (!(t instanceof Element) || t.closest(TEXT)) return;
  if (!t.closest(CONTROL)) return;
  const sel = document.getSelection();
  if (sel && !sel.isCollapsed && sel.containsNode(t, true)) return;
  e.preventDefault();
});
