import test from 'node:test';
import assert from 'node:assert/strict';
import { HTTPReader, previewHeaders, rewriteLocalURL, stripHopHeaders, upstreamHeaders } from '../src/forwarding/http.ts';

test('forwarding strips hop-by-hop and internal request headers', () => {
  const request = new Request('https://preview.example/app', { headers: {
    Connection: 'keep-alive, X-Custom-Hop', 'X-Custom-Hop': 'drop',
    Cookie: 'a=1; __Host-edgessh-preview=secret; b=2', 'X-Preview-Path': '/app',
    Origin: 'https://preview.example', Referer: 'https://preview.example/app',
  }});
  const headers = upstreamHeaders(request, 2222, 'https://preview.example');
  assert.equal(headers.has('connection'), true);
  assert.equal(headers.get('host'), '127.0.0.1:2222');
  assert.equal(headers.get('cookie'), 'a=1; b=2');
  assert.equal(headers.has('x-preview-path'), false);
  assert.equal(headers.get('origin'), 'http://127.0.0.1:2222');
}
);

test('preview response preserves safe cookies and rewrites location', () => {
  const source = new Headers();
  source.append('Set-Cookie', 'sid=abc; Domain=internal.test; Secure; Path=/');
  source.append('Set-Cookie', '__Host-edgessh-preview=bad; Path=/');
  source.set('Location', 'http://127.0.0.1:2222/login');
  source.set('Content-Length', '10');
  const result = previewHeaders(source, 2222, 'https://preview.example');
  assert.equal(result.get('location'), 'https://preview.example/login');
  assert.equal(result.get('content-length'), null);
  assert.deepEqual(result.getSetCookie(), ['sid=abc; Path=/; Secure']);
}
);

test('URL rewriting leaves foreign origins unchanged', () => {
  assert.equal(rewriteLocalURL('http://127.0.0.1:2222/a?x=1', 2222, 'https://p.test'), 'https://p.test/a?x=1');
  assert.equal(rewriteLocalURL('http://127.0.0.1:9999/a', 2222, 'https://p.test'), 'http://127.0.0.1:9999/a');
});

test('stripHopHeaders removes declared connection tokens', () => {
  const headers = new Headers({ Connection: 'X-Trace', 'X-Trace': 'drop', Upgrade: 'h2c', KeepAlive: 'x' });
  stripHopHeaders(headers);
  assert.equal(headers.has('x-trace'), false);
  assert.equal(headers.has('upgrade'), false);
  assert.equal(headers.has('keepalive'), true);
});

test('trusted cookies are namespaced and never forward host login cookies', () => {
  const request = new Request('https://main.test/_forward/abc/', { headers: {
    Cookie: 'ef_abc_sid=ok; __Host-edgessh-session=main; CF_Authorization=access; ef_other_no=bad',
  }});
  const headers = upstreamHeaders(request, 8080, 'https://main.test', '/_forward/abc');
  assert.equal(headers.get('cookie'), 'sid=ok');
  const result = previewHeaders(new Headers([
    ['Set-Cookie', 'sid=abc; Path=/; Domain=internal.test'],
    ['Set-Cookie', '__Host-edgessh-session=bad; Path=/'],
  ]), 8080, 'https://main.test', '/_forward/abc');
  assert.deepEqual(result.getSetCookie(), ['ef_abc_sid=abc; Path=/_forward/abc/; Secure; Max-Age=3600']);
});

function readerFromChunks(chunks: Uint8Array[]): HTTPReader {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]);
      else controller.close();
    },
  });
  return new HTTPReader(stream.getReader());
}

const latin1 = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));
const concatBytes = (chunks: Uint8Array[]) => {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
};

test('HTTPReader parses headers split across chunk boundaries including CR/LF', async () => {
  const wire = latin1('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-Test: yes\r\n\r\nhello');
  const pieces: Uint8Array[] = [];
  for (let index = 0; index < wire.length; index += 3) pieces.push(wire.subarray(index, index + 3));
  // 将 CRLF 拆到两个 chunk 中。
  const splitCRLF = [latin1('HTTP/1.1 200 OK\r'), latin1('\nContent-Length: 5\r'), latin1('\n\r'), latin1('\nhello')];
  for (const chunks of [pieces, splitCRLF]) {
    const reader = readerFromChunks(chunks);
    const { status, headers } = await reader.headers();
    assert.equal(status, 200);
    assert.equal(headers.get('content-length'), '5');
    const body: Uint8Array[] = [];
    while (true) {
      const chunk = await reader.bytes(64);
      if (!chunk) break;
      body.push(chunk);
    }
    assert.equal(new TextDecoder().decode(concatBytes(body)), 'hello');
  }
});

test('HTTPReader returns zero-copy views for contiguous chunks and keeps single-read semantics', async () => {
  const lineReader = readerFromChunks([latin1('HTTP/1.1 200 OK\r'), latin1('\nBody: yes\r\n\r\n')]);
  const { status, headers } = await lineReader.headers();
  assert.equal(status, 200);
  assert.equal(headers.get('body'), 'yes');

  const source = latin1('abcdefg');
  const reader = readerFromChunks([source]);
  const head = await reader.bytes(3);
  assert.equal(head?.buffer, source.buffer);
  assert.equal(new TextDecoder().decode(head!), 'abc');
  const rest = await reader.bytes(10);
  assert.equal(rest?.buffer, source.buffer);
  assert.equal(new TextDecoder().decode(rest!), 'defg');
  assert.equal(await reader.bytes(1), null);

  // 与旧实现一致：队列为空时只读取一个流 chunk，不会为凑满 max 继续等待。
  const single = readerFromChunks([latin1('ab'), latin1('cd')]);
  assert.equal(new TextDecoder().decode((await single.bytes(10))!), 'ab');
  assert.equal(new TextDecoder().decode((await single.bytes(10))!), 'cd');
  assert.equal(await single.bytes(10), null);
});

test('HTTPReader large chunked body stays linear and preserves byte order', async () => {
  const total = 1024 * 1024;
  const source = new Uint8Array(total);
  for (let index = 0; index < total; index++) source[index] = (index * 31 + 7) & 0xff;
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < total; offset += 997) chunks.push(source.subarray(offset, Math.min(total, offset + 997)));
  const reader = readerFromChunks(chunks);
  const received: Uint8Array[] = [];
  while (true) {
    const chunk = await reader.bytes(64 * 1024);
    if (!chunk) break;
    received.push(chunk);
  }
  const joined = concatBytes(received);
  assert.equal(joined.length, total);
  assert.deepEqual(joined, source);
});

test('HTTPReader enforces line and header limits incrementally', async () => {
  const longLine = readerFromChunks([latin1('abcdefgh\r\n')]);
  await assert.rejects(longLine.line(4), /HTTP line too long/);
  const noCRLF = readerFromChunks([latin1('abcd'), latin1('efgh')]);
  await assert.rejects(noCRLF.line(4), /Invalid HTTP headers/);
  const emptyLine = readerFromChunks([latin1('\r\n')]);
  assert.equal(await emptyLine.line(0), '');
  const splitCR = readerFromChunks([latin1('ab\r'), latin1('\nnext\r\n')]);
  assert.equal(await splitCR.line(8), 'ab');
  assert.equal(await splitCR.line(8), 'next');
});
