/** @template T @typedef {{items: readonly T[], next: string | undefined}} Page */
/** @template T @typedef {(cursor: string) => Promise<Page<T>>} ReadPage */

/** Collect complete listings before starting individual file requests.
 * @template T
 * @param {string} provider
 * @param {ReadPage<T>} read
 * @returns {Promise<T[]>}
 */
export async function collectPages(provider, read) {
  const seen = new Set();
  const results = [];
  let cursor = '';
  for (;;) {
    const page = await read(cursor);
    for (const entry of page.items) results.push(entry);
    if (!page.next) return results;
    if (seen.has(page.next)) throw new Error('Repeated ' + provider + ' page token');
    cursor = page.next;
    seen.add(cursor);
  }
}

/** @param {string} value @returns {string} */
function decodeXml(value) {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

/** @param {string} xml @returns {Page<string>} */
export function bucketPage(xml) {
  if (!/<ListBucketResult(?:\s[^>]*)?>[\s\S]*<\/ListBucketResult>/.test(xml)) {
    throw new Error('Invalid bucket listing');
  }
  const items = [];
  for (const [,key] of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
    if (key) items.push(decodeXml(key));
  }
  const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
  if (!token && /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml)) {
    throw new Error('Truncated bucket listing without a continuation token');
  }
  return {items, next:token && decodeXml(token)};
}
