import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resumableMedia } from '../baremod/audio-resume.mjs';

test('real HTTP disconnect resumes the remaining bytes and preserves source headers', async () => {
  const requests = [];
  const payload = Buffer.from('abcdef');
  const server = http.createServer((req, res) => {
    requests.push(req.headers);
    const start = req.headers.range ? Number(/bytes=(\d+)-/.exec(req.headers.range)[1]) : 0;
    const headers = { 'content-type': 'video/mp4', 'content-length': 6 - start,
      'accept-ranges': 'bytes', etag: '"video"' };
    if (req.headers.range) headers['content-range'] = `bytes ${start}-5/6`;
    res.writeHead(req.headers.range ? 206 : 200, headers);
    res.flushHeaders();
    if (req.headers.range) res.end(payload.subarray(start));
    else { res.write(payload.subarray(0, 3)); setTimeout(() => res.destroy(), 50); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/video`;
    const originalHeaders = { Referer: 'https://aether.ist/media/test', Origin: 'https://aether.ist' };
    const convert = res => ({ status: res.status, headers: res.headers, body: res.body });
    const original = convert(await fetch(url, { headers: originalHeaders }));
    const result = resumableMedia(original, async (start, end, validator) => convert(await fetch(url, {
      headers: { ...originalHeaders, Range: `bytes=${start}-${end}`, 'If-Range': validator },
    })));
    assert.equal(await new Response(result.body).text(), 'abcdef');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].range, 'bytes=3-5');
    assert.equal(requests[1]['if-range'], '"video"');
    assert.equal(requests[1].referer, originalHeaders.Referer);
    assert.equal(requests[1].origin, originalHeaders.Origin);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
