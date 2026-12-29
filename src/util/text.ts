// Small text helpers shared by the parsers that read third-party HTML, XML and mail headers.

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#039;': "'", '&apos;': "'", '&nbsp;': ' ' };

/** Decode the common entities in one pass, so "&amp;lt;" becomes the literal "&lt;" and is never decoded twice. */
export const decodeEntities = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#0?39|apos|nbsp);/g, (e) => ENTITIES[e]);

/** Remove tags, repeating until none is left (one pass can leave a new tag behind in "<<b>script>"). */
export function stripTags(s: string, replacement = ' '): string {
  let out = s, prev;
  do { prev = out; out = out.replace(/<[^<>]+>/g, replacement); } while (out !== prev);
  return out;
}

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
