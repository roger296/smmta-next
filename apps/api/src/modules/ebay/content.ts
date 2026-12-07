/**
 * Listing content (decision B16). Pure.
 *
 *  - Title: the group or product name, cut at a word boundary to the site's limit.
 *  - Description: the long description as sanitised HTML (eBay refuses active
 *    content: no scripts, frames, forms, styles or event attributes).
 *  - Images: absolute https addresses only; relative upload paths are made
 *    absolute against the public base; anything else is dropped. eBay takes 24.
 */

export function cutTitle(name: string, max: number): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  const out = space > 0 ? cut.slice(0, space) : clean.slice(0, max);
  return out.replace(/[\s,;:–-]+$/, '');
}

const ALLOWED_TAGS = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'h5', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'span', 'div', 'hr']);
const DROP_WITH_CONTENT = /<(script|style|iframe|object|embed|form|noscript|template|svg|math)\b[\s\S]*?<\/\1\s*>/gi;

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Keeps a small set of formatting tags, with no attributes; escapes the rest. */
export function sanitiseHtml(input: string | null | undefined): string {
  if (!input) return '';
  const text = input.trim();
  if (!/<[a-z!/]/i.test(text)) {
    // Plain text: paragraphs from blank lines, line breaks kept.
    return text
      .split(/\n{2,}/)
      .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`)
      .join('');
  }
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(DROP_WITH_CONTENT, '')
    .replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (tag, name: string) => {
      const n = name.toLowerCase();
      if (!ALLOWED_TAGS.has(n)) return '';
      const closing = tag.startsWith('</');
      if (n === 'br' || n === 'hr') return `<${n}>`;
      return closing ? `</${n}>` : `<${n}>`;
    })
    .replace(/<[^>]*$/g, '')
    .trim();
}

/** Absolute https image addresses, in order, without duplicates; at most `max`. */
export function imageUrls(candidates: Array<string | null | undefined>, publicBase: string, max = 24): string[] {
  const out: string[] = [];
  let base: URL | null = null;
  try {
    base = publicBase ? new URL(publicBase) : null;
  } catch {
    base = null;
  }
  for (const raw of candidates) {
    const s = (raw ?? '').trim();
    if (!s) continue;
    let url: URL;
    try {
      url = s.startsWith('/') && base ? new URL(s, base.origin) : new URL(s);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:') continue;
    const href = url.toString();
    if (!out.includes(href)) out.push(href);
    if (out.length >= max) break;
  }
  return out;
}

/** A barcode eBay will accept: 8, 12, 13 or 14 digits. */
export function validGtin(v: string | null | undefined): string | null {
  const s = (v ?? '').replace(/\s+/g, '');
  return /^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(s) ? s : null;
}

export interface AspectSource {
  brand: string | null;
  mpn: string | null;
  ean: string | null;
  attributes: Record<string, string> | null;
}

/**
 * Item specifics for a product: the category's defaults, then the product's
 * own facts on top. Attribute keys are matched to the site's aspect names
 * case-insensitively (colour matches Colour or Color); size goes through the
 * size map and is left out when unmapped.
 */
export function aspectsFor(
  p: AspectSource,
  category: { defaultAspects: Record<string, string[]>; aspectNames: string[]; sizeAspectName: string | null },
  mapSizeFn: (size: string) => string | null,
  opts: { exclude?: string[] } = {},
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(category.defaultAspects)) if (v.length) out[k] = [...v];
  const nameFor = (wanted: RegExp, fallback: string) => category.aspectNames.find((n) => wanted.test(n)) ?? fallback;
  if (p.brand?.trim()) out[nameFor(/^brand$/i, 'Brand')] = [p.brand.trim()];
  if (p.mpn?.trim()) out[nameFor(/^mpn$|manufacturer part number/i, 'MPN')] = [p.mpn.trim()];
  const gtin = validGtin(p.ean);
  if (gtin) out[nameFor(/^ean$/i, 'EAN')] = [gtin];
  for (const [key, value] of Object.entries(p.attributes ?? {})) {
    if (!value) continue;
    if (/^size$/i.test(key)) {
      const mapped = mapSizeFn(value);
      if (mapped) out[category.sizeAspectName ?? nameFor(/\bsize\b/i, 'Size')] = [mapped];
      continue;
    }
    const re = /^colou?r$/i.test(key) ? /^colou?r$/i : new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const name = category.aspectNames.find((n) => re.test(n));
    if (name) out[name] = [value];
  }
  for (const k of opts.exclude ?? []) delete out[k];
  return out;
}
