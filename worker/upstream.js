import { connect } from 'cloudflare:sockets';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const UPSTREAM_TIMEOUT_MS = 120_000;

function indexOfSequence(bytes, from, sequence) {
  const needle = encoder.encode(sequence);
  outer: for (let i = from; i <= bytes.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function decodeChunked(bytes) {
  const parts = [];
  let offset = 0;
  while (offset < bytes.length) {
    const lineEnd = indexOfSequence(bytes, offset, '\r\n');
    if (lineEnd < 0) break;
    const sizeText = decoder.decode(bytes.subarray(offset, lineEnd)).split(';')[0].trim();
    const size = Number.parseInt(sizeText, 16);
    offset = lineEnd + 2;
    if (!Number.isFinite(size) || size < 0) break;
    if (size === 0) break;
    parts.push(bytes.subarray(offset, offset + size));
    offset += size + 2;
  }

  const length = parts.reduce((total, part) => total + part.length, 0);
  const decoded = new Uint8Array(length);
  let position = 0;
  for (const part of parts) {
    decoded.set(part, position);
    position += part.length;
  }
  return decoded;
}

function buildRequest(url, method, headers, body) {
  const target = new URL(url);
  const lines = [
    `${method} ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'Connection: close',
    'Accept-Encoding: identity',
  ];
  for (const [name, value] of Object.entries(headers)) {
    if (/^(host|connection|transfer-encoding|content-length)$/i.test(name)) continue;
    lines.push(`${name}: ${value}`);
  }
  if (body !== undefined && body !== null) {
    lines.push(`Content-Length: ${encoder.encode(typeof body === 'string' ? body : String(body)).byteLength}`);
  }
  lines.push('', '');
  const head = encoder.encode(lines.join('\r\n'));
  if (body === undefined || body === null) return head;
  const bodyBytes = typeof body === 'string' ? encoder.encode(body) : body;
  const request = new Uint8Array(head.byteLength + bodyBytes.byteLength);
  request.set(head, 0);
  request.set(bodyBytes, head.byteLength);
  return request;
}

function parseResponse(bytes) {
  const headerEnd = indexOfSequence(bytes, 0, '\r\n\r\n');
  if (headerEnd < 0) throw new Error('Malformed response from Adaption.');

  const lines = decoder.decode(bytes.subarray(0, headerEnd)).split('\r\n');
  const status = Number(lines.shift()?.match(/HTTP\/\d(?:\.\d)?\s+(\d{3})/)?.[1] || 0);
  const responseHeaders = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) responseHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }

  let body = bytes.subarray(headerEnd + 4);
  if (/chunked/i.test(responseHeaders.get('Transfer-Encoding') || '')) {
    body = decodeChunked(body);
  } else if (responseHeaders.has('Content-Length')) {
    body = body.subarray(0, Number(responseHeaders.get('Content-Length')) || 0);
  }
  responseHeaders.delete('Transfer-Encoding');
  responseHeaders.delete('Connection');

  return new Response(body, { status: status >= 100 && status <= 599 ? status : 502, headers: responseHeaders });
}

/**
 * Adaption rejects requests that carry Cloudflare's injected `Cf-Worker` header.
 * A direct TLS socket egresses without that header; fetch remains available for
 * environments (local tests) where the sockets API is not present.
 */
export async function upstreamFetch(url, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(url);
  let socket;
  let timer;
  try {
    socket = connect(
      { hostname: target.hostname, port: Number(target.port) || 443 },
      { secureTransport: 'on' },
    );
    const writer = socket.writable.getWriter();
    await writer.write(buildRequest(url, method, headers, body));
    writer.releaseLock();

    timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }, UPSTREAM_TIMEOUT_MS);

    const chunks = [];
    const reader = socket.readable.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    const raw = new Uint8Array(length);
    let position = 0;
    for (const chunk of chunks) {
      raw.set(chunk, position);
      position += chunk.byteLength;
    }
    return parseResponse(raw);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
  }
}
