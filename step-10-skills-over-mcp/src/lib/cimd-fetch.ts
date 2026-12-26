/**
 * Transport for @better-auth/cimd's `fetchClientMetadataResource` option.
 *
 * The plugin already validates that a client_id URL is HTTPS and points at a
 * public host before calling this function (see @better-auth/cimd's
 * `validateClientIdUrl`), so this transport's own job is narrower: never
 * follow a redirect a validated host sends back, since that would let an
 * otherwise-trusted URL point the fetch somewhere unvalidated (private
 * network, cloud metadata endpoint, a different origin entirely). A 304 Not
 * Modified is not a redirect — it's the expected response when Better Auth's
 * CIMD plugin revalidates a cached document with `If-None-Match`, so it must
 * pass through untouched.
 *
 * Note: @better-auth/cimd's own docs ask this transport to also resolve the
 * hostname exactly once and pin the resolved address for the connection
 * (anti DNS-rebinding). Cloudflare Workers' `fetch` has no API for pinning a
 * resolved IP to a connection, so that guarantee isn't achievable here — this
 * transport covers redirect refusal only, which is what the step's own
 * security-review prompt asks for.
 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function safeFetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(input, { ...init, redirect: "manual" });
  if (REDIRECT_STATUSES.has(response.status)) {
    throw new Error(
      `Refusing to follow a redirect (HTTP ${response.status}) while fetching client metadata from ${String(input)}`,
    );
  }
  return response;
}
