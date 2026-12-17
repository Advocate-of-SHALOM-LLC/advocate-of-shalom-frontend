import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Proof that a deploy was asked for by someone signed in to the Studio.
 *
 * The Studio saves a short-lived `deployRequest` document, which Sanity only
 * lets an editor of this project do, holding the SHA-256 of a random nonce.
 * It then sends the document's ID and the nonce itself here. Published
 * documents are publicly readable, so the ID and hash prove nothing alone;
 * the nonce is never stored. The Studio deletes the document afterwards.
 */

const MAX_AGE_MS = 2 * 60 * 1000;
/** Clocks on this server and Sanity's may differ slightly. */
const CLOCK_SKEW_MS = 30 * 1000;

export async function verifyDeployRequest(requestId: unknown, nonce: unknown, target: string): Promise<boolean> {
  if (typeof requestId !== 'string' || !/^deployRequest-[\w-]{8,64}$/.test(requestId)) return false;
  if (typeof nonce !== 'string' || nonce.length < 32 || nonce.length > 128) return false;

  const projectId = process.env.VITE_SANITY_PROJECT_ID;
  if (!projectId) throw new Error('VITE_SANITY_PROJECT_ID is not set');

  // The live API, not the CDN: the document was saved a moment ago.
  const params = new URLSearchParams({
    query: '*[_type == "deployRequest" && _id == $id][0]{ nonceHash, target, _updatedAt }',
    $id: JSON.stringify(requestId),
  });
  const res = await fetch(`https://${projectId}.api.sanity.io/v2024-01-01/data/query/production?${params}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Sanity returned ${res.status}`);
  const { result } = (await res.json()) as {
    result: { nonceHash?: string; target?: string; _updatedAt?: string } | null;
  };
  if (!result || result.target !== target) return false;

  const age = Date.now() - Date.parse(result._updatedAt ?? '');
  if (!(age > -CLOCK_SKEW_MS && age < MAX_AGE_MS)) return false;

  const expected = Buffer.from(String(result.nonceHash ?? ''));
  const given = Buffer.from(createHash('sha256').update(nonce).digest('hex'));
  return expected.length === given.length && timingSafeEqual(expected, given);
}
