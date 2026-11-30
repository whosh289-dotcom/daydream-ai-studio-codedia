import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { onRequest } from '../functions/_middleware.js';

const root = new URL('..', import.meta.url);

describe('crawler access', () => {
  test('robots.txt disallows every crawler', () => {
    const robots = readFileSync(new URL('public/robots.txt', root), 'utf8');
    expect(robots).toMatch(/User-agent: \*\s*Disallow: \/\s*Noindex: \//);
    for (const agent of ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'OAI-SearchBot']) {
      expect(robots).not.toContain(`User-agent: ${agent}`);
      expect(robots).not.toContain(`User-agent: ${agent}\nAllow: /`);
    }
  });

  test('every user agent receives a noindex robots header', async () => {
    for (const userAgent of ['GPTBot/1.0', 'ClaudeBot/1.0', 'Mozilla/5.0 GenericSearchBot']) {
      const response = await onRequest({
        request: new Request('https://daydream-ai-studio.pages.dev/', { headers: { 'user-agent': userAgent } }),
        next: async () => new Response('ok'),
      });
      expect(response.headers.get('X-Robots-Tag')).toMatch(/^noindex/);
    }
  });

  test('index.html and _headers also stay noindex', () => {
    const html = readFileSync(new URL('index.html', root), 'utf8');
    const headers = readFileSync(new URL('public/_headers', root), 'utf8');
    expect(html).toMatch(/<meta name="robots" content="noindex/);
    expect(html).toMatch(/<meta name="googlebot" content="noindex/);
    expect(headers).toMatch(/X-Robots-Tag: noindex, nofollow, noarchive, nosnippet, noimageindex/);
  });
});
