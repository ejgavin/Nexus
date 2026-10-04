import Bare from '/baremod/index.mjs';
self.onmessage = async ({ data: backend }) => {
  try {
    const bare = new Bare(backend + '/api/bare/');
    const response = await bare.request(new URL('https://destination.test/upload'), 'POST', new Uint8Array([0, 1, 255]), { Cookie: 'private-cookie' }, null);
    const data = await new Response(response.body).json();
    self.postMessage({ ok: response.status === 200 && data.body === 'AAH/' && data.url === 'https://destination.test/upload' });
  } catch (error) { self.postMessage({ ok: false, error: error.message }); }
};
