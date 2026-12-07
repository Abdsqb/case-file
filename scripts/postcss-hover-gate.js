/**
 * postcss-hover-gate — :hover only for a mouse, and a press look for a finger.
 *
 * A touch screen has no hover, but Chrome and Safari still apply :hover to
 * whatever was last tapped and leave it there until something else is tapped:
 * a button stays lit after the finger has gone, a row stays highlighted, a
 * card keeps its raised look. And while the finger is actually down there is
 * no feedback at all, because nothing in the app styles :active.
 *
 * So, at build time, every rule whose selector hovers is rewritten:
 *
 *   .btn:hover { … }
 *     → :where(html[data-mouse]) .btn:hover { … }
 *       — the hover look, only while a mouse is what is in use
 *         (lib/pointer.js sets data-mouse on <html>);
 *     + :where(html:not([data-mouse])) .btn:active { … }
 *       — the same look under a finger while it is pressed, and gone the
 *         moment it lifts. Only for rules that paint (colour, background,
 *         border colour, shadow, opacity): a press that moved layout, revealed
 *         a panel or ran a transform would make the page jump under the
 *         finger, so those stay mouse-only.
 *
 * :where() adds nothing to specificity, so every rule wins and loses exactly
 * as it did before. With a mouse the stylesheet behaves exactly as written.
 *
 * Left alone: selectors that already ask about data-mouse, and :hover inside
 * :not(), :is() or :where() (negated or one branch of several, a prefix would
 * change what they mean). :has(… :hover) is gated like any other.
 */

const PAINT = /^(--|color$|background(-color|-image)?$|border(-(top|right|bottom|left|block|inline)(-(start|end))?)?-color$|outline-color$|box-shadow$|text-decoration|text-underline|opacity$|fill$|stroke$|filter$|cursor$|transition)/;

/** The selector with every parenthesised group emptied, :has() kept. */
function outsideParens(sel) {
  let out = '';
  let depth = 0;
  let keep = [];
  for (let i = 0; i < sel.length; i += 1) {
    const c = sel[i];
    if (c === '(') {
      const has = /:has$/.test(sel.slice(0, i));
      keep.push(depth === 0 ? has : keep[keep.length - 1]);
      depth += 1;
      out += c;
      continue;
    }
    if (c === ')') { depth -= 1; keep.pop(); out += c; continue; }
    if (depth === 0 || keep[keep.length - 1]) out += c;
  }
  return out;
}

/** Where the first compound selector ends (index of the first top-level combinator). */
function firstCompoundEnd(sel) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < sel.length; i += 1) {
    const c = sel[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    else if (depth === 0 && /[\s>+~]/.test(c)) return i;
  }
  return sel.length;
}

/** The selector, matching only when <html> carries (or lacks) data-mouse. */
function gate(sel, cond) {
  const s = sel.trim();
  if (/^(html|:root)(?![\w-])/.test(s)) {
    const end = firstCompoundEnd(s);
    return `${s.slice(0, end)}:where(${cond})${s.slice(end)}`;
  }
  return `:where(html${cond}) ${s}`;
}

/** :hover → :active, in the last compound only, outside any parentheses. */
function pressed(sel) {
  const s = sel.trim();
  let depth = 0;
  let lastTop = -1;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    else if (depth === 0 && /[\s>+~]/.test(c)) lastTop = i;
  }
  const head = s.slice(0, lastTop + 1);
  const tail = s.slice(lastTop + 1);
  if (/:hover/.test(outsideParens(head))) return null;   // a parent hovers: not a press on this
  if (!/:hover/.test(outsideParens(tail))) return null;
  return head + tail.replace(/:hover(?![\w-])/g, ':active');
}

const DONE = Symbol('hover-gate');

export default function hoverGate() {
  return {
    postcssPlugin: 'hover-gate',
    Rule(rule) {
      if (rule[DONE] || !rule.selector.includes(':hover')) return;
      if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
      rule[DONE] = true;

      const plain = [];
      const mouse = [];
      const touch = [];
      let paints = true;
      rule.walkDecls((d) => { if (!PAINT.test(d.prop)) paints = false; });

      for (const sel of rule.selectors) {
        if (!sel.includes(':hover') || sel.includes('data-mouse') || !/:hover/.test(outsideParens(sel))) {
          plain.push(sel);
          continue;
        }
        mouse.push(gate(sel, '[data-mouse]'));
        const p = paints && pressed(sel);
        if (p) touch.push(gate(p, ':not([data-mouse])'));
      }
      if (!mouse.length) return;

      rule.selectors = [...plain, ...mouse];
      if (touch.length) {
        const press = rule.clone({ selectors: touch });
        press[DONE] = true;
        rule.after(press);
      }
    },
  };
}
hoverGate.postcss = true;
