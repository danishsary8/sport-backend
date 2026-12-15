/** Removes accents (é → e) so "Mbappe" and "Mbappé" match. Khmer script is left as it is. */
export function foldAccents(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
}

const aliases = new Map([
  ['ស្បែកជើងបាល់ទាត់', 'boots'], ['ស្បែកជើង', 'boots'],
  ['អាវបាល់ទាត់', 'jerseys'], ['អាវកីឡា', 'jerseys'],
  ['បាល់ទាត់', 'balls'], ['បាល់', 'balls'],
  ['អាឌីដាស', 'adidas'], ['អាឌីដាស់', 'adidas'],
  ['ណៃគី', 'nike'], ['នីកេ', 'nike'], ['ពូម៉ា', 'puma'],
]);

/** How a customer's search text is compared with products' search_text. */
export function searchNeedle(q: string): string {
  const words = foldAccents(q.toLowerCase())
    .replace(/[០-៩]/g, (digit) => String(digit.charCodeAt(0) - 0x17e0))
    .trim();
  return words.split(/\s+/).map((word) => {
    const joined = word.replace(/\u200b/g, '');
    if (aliases.has(joined)) return aliases.get(joined);
    const parts = word.split('\u200b').filter(Boolean);
    return parts.some((part) => aliases.has(part))
      ? parts.map((part) => aliases.get(part) ?? part).join(' ')
      : joined;
  }).filter(Boolean).join(' ');
}

// Separate category from brand/model so both must match, in either order.
export function searchTerms(q: string) {
  const words = searchNeedle(q).split(' ');
  const category = words.find((word) => ['boots', 'jerseys', 'balls'].includes(word));
  const text = words.filter((word) => word !== category).join(' ');
  return { category, text };
}

/** Lower-cased, accent-free text the trigram index searches: names, brand, club, league, colour. */
export function buildSearchText(parts: (string | null | undefined)[]): string {
  return foldAccents(parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' ')
    .toLowerCase())
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
