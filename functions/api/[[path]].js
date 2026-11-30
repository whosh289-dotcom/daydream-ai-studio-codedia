/**
 * Pages advanced mode: forward /api/* to the credentialed API Worker through
 * the `API` service binding. Pages itself holds no secrets.
 */
export async function onRequest({ request, env }) {
  if (!env.API) return new Response('API service binding is missing.', { status: 500 });
  const url = new URL(request.url);
  return env.API.fetch(new Request(url.toString(), request));
}
