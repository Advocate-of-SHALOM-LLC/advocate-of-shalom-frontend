/**
 * Server-side checks for the contact form. Anything the page reports can be
 * forged by a script posting straight to the endpoint, so these run here.
 * (Adapted from RMWS; the per-visitor rate limit is in send-message's config.)
 */

/** Browsers always send Origin on a cross-site POST; it must be this site. */
export function fromThisSite(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

const LINK = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}/gi;
const MARKUP = /<a\s+href|\[url[=\]]|\[link[=\]]/i;

/**
 * Why a message looks like spam, or null. Kept narrow on purpose: a match is
 * filed as archived in the dashboard rather than emailed, never thrown away.
 */
export function spamReason(values: string[]): string | null {
  const text = values.join('\n');
  if (MARKUP.test(text)) return 'contains link markup';
  const links = text.match(LINK)?.length ?? 0;
  return links > 2 ? `contains ${links} links` : null;
}
