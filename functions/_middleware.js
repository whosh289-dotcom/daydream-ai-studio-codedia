/**
 * The studio is private. No crawler — including AI crawlers — may index it.
 * Pages _headers does not apply to Pages Functions (/api/*), so security
 * headers are also enforced here on every dynamic/API response.
 */
const HIDDEN = 'noindex, nofollow, noarchive, nosnippet, noimageindex';

export async function onRequest(context) {
  const response = await context.next();
  const headers = new Headers(response.headers);
  headers.set('X-Robots-Tag', HIDDEN);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('X-Permitted-Cross-Domain-Policies', 'none');
  headers.set('NEL', '{"max_age": 0}');
  headers.set('Report-To', '{}');
  headers.set('x-zero-retention', 'enforced');

  const url = new URL(context.request.url);
  if (url.pathname.startsWith('/api/')) {
    headers.set('Cache-Control', 'no-store');
    if (!headers.has('Content-Security-Policy')) {
      headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
