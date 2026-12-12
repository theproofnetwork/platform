/**
 * Building the page. Everything is made with createElement and createTextNode:
 * text written by someone else goes in as text, never as markup, so there is
 * nothing to escape and nothing that can be injected. There is deliberately no
 * innerHTML anywhere in this folder (a test looks for it).
 */

const SVG = 'http://www.w3.org/2000/svg';

function apply(el, props) {
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.setAttribute('class', String(value));
    // Styles go through the style object, not an attribute: the page's security policy refuses style attributes.
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
}

function addChildren(doc, el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'object' ? child : doc.createTextNode(String(child)));
  }
}

/** An HTML element: `h(doc, 'p', {class: 'note'}, 'text', childElement)`. */
export function h(doc, tag, props = {}, ...children) {
  const el = doc.createElement(tag);
  apply(el, props);
  addChildren(doc, el, children);
  return el;
}

/** An SVG element. */
export function s(doc, tag, props = {}, ...children) {
  const el = doc.createElementNS(SVG, tag);
  apply(el, props);
  addChildren(doc, el, children);
  return el;
}

/** An address that is safe to link to: http or https and nothing else, else `null`. */
export function safeLink(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** A link to somewhere else: opens in a new tab, tells the other site nothing about us, and says where it goes. */
export function externalLink(doc, url, text) {
  const href = safeLink(url);
  if (!href) return h(doc, 'span', { class: 'dead-link' }, text ?? String(url));
  return h(doc, 'a', { href, target: '_blank', rel: 'noopener noreferrer nofollow', title: href }, text ?? new URL(href).host);
}

/** Removes everything inside an element. */
export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

/** A number with thousands separators. */
export function num(n) {
  return Number(n).toLocaleString('en-US');
}

/** A size in bytes a person can read. */
export function bytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)} KB`;
  return `${n} bytes`;
}

/** A board's tag without the shared `qed:` prefix, for tight places. */
export function shortBoard(tag) {
  return String(tag).replace(/^qed:/, '');
}

/** Adds children to an element, skipping anything empty (null, undefined, false), as `h` and `s` do. The DOM's own `append(null)` writes the word "null". */
export function add(el, ...children) {
  addChildren(el.ownerDocument, el, children);
  return el;
}
