!(function (e, t) {
  'object' == typeof exports && 'undefined' != typeof module
    ? t(exports)
    : 'function' == typeof define && define.amd
      ? define(['exports'], t)
      : t(((e = 'undefined' != typeof globalThis ? globalThis : e || self).BareMux = {}));
})(this, function (e) {
  'use strict';
  const t = globalThis.fetch,
    r = globalThis.SharedWorker,
    a = globalThis.localStorage,
    o = globalThis.navigator.serviceWorker,
    s = MessagePort.prototype.postMessage,
    n = {
      prototype: { send: WebSocket.prototype.send },
      CLOSED: WebSocket.CLOSED,
      CLOSING: WebSocket.CLOSING,
      CONNECTING: WebSocket.CONNECTING,
      OPEN: WebSocket.OPEN
    };
  function nexusMuxLog(message, details) {
    try { if (a?.getItem('nexus-scramjet-logs') !== '1') return; } catch (_) { return; }
    console.log('%c[Nexus:mux]', 'color:#34d399;font-weight:700', message, details || '');
  }
  function nexusMuxDebug(...args) {
    try { if (a?.getItem('nexus-scramjet-logs') !== '1') return; } catch (_) { return; }
    console.debug(...args);
  }
  // Keep SharedWorker owners alive for as long as their transferred ports are
  // in use. Some browser profiles garbage-collect the SharedWorker object
  // after its port is handed to the service worker, leaving a perfectly valid
  // looking MessagePort that never answers ping.
  const nexusMuxWorkers = [];
  let nexusMuxRecoverySequence = 0;
  function currentNexusMuxPath(fallback) {
    try { return a['bare-mux-path'] || fallback; } catch (_) { return fallback; }
  }
  function nextNexusMuxPath(path) {
    const original = path || '/m4thx/worker.js';
    try {
      const url = new URL(original, globalThis.location?.href || 'http://localhost/');
      url.searchParams.set('muxRecovery', `${Date.now()}-${++nexusMuxRecoverySequence}`);
      return url.origin === globalThis.location?.origin ? url.pathname + url.search : url.href;
    } catch (_) {
      return original + (original.includes('?') ? '&' : '?') + 'muxRecovery=' + Date.now() + '-' + (++nexusMuxRecoverySequence);
    }
  }
  function createNexusMuxWorker(url) {
    const worker = new r(url, 'nexus-bare-mux-v9');
    nexusMuxWorkers.push(worker);
    return worker;
  }
  async function c(attempt = 0) {
    const e = (await self.clients.matchAll({ type: 'window', includeUncontrolled: !0 })).map(async (e) => {
        const t = await (function (e) {
          let t = new MessageChannel();
          return new Promise((r) => {
            // Register before asking for the reply. A fast responder can answer
            // in the same task, and some browsers otherwise lose the handoff.
            t.port1.onmessage = (e) => {
              r(e.data);
            };
            e.postMessage({ type: 'getPort', port: t.port2 }, [t.port2]);
          });
        })(e);
        return (await i(t), t);
      }),
      t = Promise.race([Promise.any(e), new Promise((e, t) => setTimeout(t, 1e3, new TypeError('timeout')))]);
    try {
      return await t;
    } catch (error) {
      if (error instanceof AggregateError)
        throw (
          console.error('bare-mux: failed to get a bare-mux SharedWorker MessagePort as all clients returned an invalid MessagePort.'),
          new Error('All clients returned an invalid MessagePort.')
        );
      if (attempt >= 4) {
        throw new Error('BareMux SharedWorker port unavailable after 5 attempts');
      }
      return (nexusMuxDebug('bare-mux: failed to get a SharedWorker MessagePort within 1s; retrying'), await c(attempt + 1));
    }
  }
  function i(e) {
    const t = new MessageChannel(),
      r = new Promise((e, r) => {
        ((t.port1.onmessage = (t) => {
          'pong' === t.data.type && e();
        }),
          setTimeout(r, 1500));
      });
    return (s.call(e, { message: { type: 'ping' }, port: t.port2 }, [t.port2]), r);
  }
  function l(e, t) {
    const a = createNexusMuxWorker(e);
    return (
      t &&
        o.addEventListener('message', async (t) => {
          if ('getPort' === t.data.type && t.data.port) {
            nexusMuxLog('service worker requested a SharedWorker port');
            // Return the port immediately. The page's setTransport() call
            // uses this same SharedWorker, so waiting for
            // __nexusMuxTransportReady here creates a circular wait:
            // setTransport waits for the port while the port responder waits
            // for setTransport. The service worker can receive the transport
            // configuration immediately after this handoff.
            const worker = createNexusMuxWorker(currentNexusMuxPath(e));
            try { worker.port.start(); } catch (_) {}
            s.call(t.data.port, worker.port, [worker.port]);
          }
        }),
      (() => {
        try { a.port.start(); } catch (_) {}
        return a.port;
      })()
    );
  }
  let h = null;
  function d() {
    if (null === h) {
      const e = new MessageChannel(),
        t = new ReadableStream();
      let r;
      try {
        (s.call(e.port1, t, [t]), (r = !0));
      } catch (e) {
        r = !1;
      }
      return ((h = r), r);
    }
    return h;
  }
  class p {
    constructor(e) {
      ((this.channel = new BroadcastChannel('bare-mux')),
        e instanceof MessagePort || e instanceof Promise ? (this.port = e) : this.createChannel(e, !0));
    }
    createChannel(e, t) {
      if (self.clients)
        ((this.port = c()),
          (this.channel.onmessage = (e) => {
            'refreshPort' === e.data.type && (this.port = c());
          }));
      else if (e && SharedWorker) {
        if (!e.startsWith('/') && !e.includes('://')) throw new Error('Invalid URL. Must be absolute or start at the root.');
        ((this.port = l(e, t)), nexusMuxDebug('bare-mux: setting localStorage bare-mux-path to', e), (a['bare-mux-path'] = e));
      } else {
        if (!SharedWorker) throw new Error('Unable to get a channel to the SharedWorker.');
        {
          const e = a['bare-mux-path'];
          if ((nexusMuxDebug('bare-mux: got localStorage bare-mux-path:', e), !e))
            throw new Error('Unable to get bare-mux workerPath from localStorage.');
          this.port = l(e, t);
        }
      }
    }
    async sendMessage(e, t, retryCount = 0) {
      this.port instanceof Promise && (this.port = await this.port);
      try {
        await i(this.port);
      } catch {
        if (retryCount >= 4) {
          throw new Error('BareMux SharedWorker ping failed after 5 attempts');
        }
        const recoveryPath = nextNexusMuxPath(currentNexusMuxPath('/m4thx/worker.js'));
        return (
          nexusMuxDebug('bare-mux: worker ping timed out; rotating poisoned SharedWorker', recoveryPath),
          this.createChannel(recoveryPath, !1),
          await this.sendMessage(e, t, retryCount + 1)
        );
      }
      const r = new MessageChannel(),
        a = [r.port2, ...(t || [])],
        o = new Promise((e, t) => {
          r.port1.onmessage = (r) => {
            const a = r.data;
            'error' === a.type ? t(a.error) : e(a);
          };
        });
      return (s.call(this.port, { message: e, port: r.port2 }, a), await o);
    }
  }
  class u extends EventTarget {
    constructor(e, t = [], r, a) {
      (super(), (this.protocols = t), (this.readyState = n.CONNECTING), (this.url = e.toString()), (this.protocols = t));
      this._messageCount = 0;
      nexusMuxLog('websocket request handed to selected transport', {
        url: this.url,
        protocols: t,
        browserWebSocketOpened: false,
      });
      const o = (e) => {
          ((this.protocols = e), (this.readyState = n.OPEN));
          nexusMuxLog('websocket transport opened', { url: this.url, protocol: e || '' });
          const t = new Event('open');
          this.dispatchEvent(t);
        },
        s = async (e) => {
          this._messageCount += 1;
          nexusMuxLog('websocket transport message', {
            url: this.url,
            sequence: this._messageCount,
            type: e instanceof ArrayBuffer ? 'ArrayBuffer' : typeof e,
            bytes: typeof e === 'string' ? new TextEncoder().encode(e).byteLength : e?.byteLength ?? e?.size ?? 0,
          });
          const t = new MessageEvent('message', { data: e });
          this.dispatchEvent(t);
        },
        c = (e, t) => {
          this.readyState = n.CLOSED;
          nexusMuxLog('websocket transport closed', { url: this.url, code: e, reason: t || '', messages: this._messageCount });
          const r = new CloseEvent('close', { code: e, reason: t });
          this.dispatchEvent(r);
        },
        i = () => {
          this.readyState = n.CLOSED;
          nexusMuxLog('websocket transport error', { url: this.url });
          const e = new Event('error');
          this.dispatchEvent(e);
        };
      ((this.channel = new MessageChannel()),
        (this.channel.port1.onmessage = (e) => {
          'open' === e.data.type
            ? o(e.data.args[0])
            : 'message' === e.data.type
              ? s(e.data.args[0])
              : 'close' === e.data.type
                ? c(e.data.args[0], e.data.args[1])
                : 'error' === e.data.type && i();
        }),
        r.sendMessage({ type: 'websocket', websocket: { url: e.toString(), protocols: t, requestHeaders: a, channel: this.channel.port2 } }, [
          this.channel.port2
        ]));
    }
    send(...e) {
      if (this.readyState === n.CONNECTING) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.");
      let t = e[0];
      nexusMuxLog('websocket send handed to selected transport', {
        url: this.url,
        type: typeof t,
        bytes: typeof t === 'string' ? new TextEncoder().encode(t).byteLength : t?.byteLength ?? t?.size ?? 0,
      });
      (t.buffer && (t = t.buffer.slice(t.byteOffset, t.byteOffset + t.byteLength)),
        s.call(this.channel.port1, { type: 'data', data: t }, t instanceof ArrayBuffer ? [t] : []));
    }
    close(e, t) {
      nexusMuxLog('websocket close handed to selected transport', { url: this.url, code: e, reason: t || '' });
      s.call(this.channel.port1, { type: 'close', closeCode: e, closeReason: t });
    }
  }
  function w(e, t, r) {
    (console.error(`error while processing '${r}': `, t), e.postMessage({ type: 'error', error: t }));
  }
  function f(e) {
    for (let t = 0; t < e.length; t++) {
      const r = e[t];
      if (!"!#$%&'*+-.0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ^_`abcdefghijklmnopqrstuvwxyz|~".includes(r)) return !1;
    }
    return !0;
  }
  const g = ['ws:', 'wss:'],
    y = [101, 204, 205, 304],
    b = [301, 302, 303, 307, 308];
  class m {
    constructor(e) {
      this.worker = new p(e);
    }
    createWebSocket(e, t = [], r, a) {
      try {
        e = new URL(e);
      } catch (t) {
        throw new DOMException(`Faiiled to construct 'WebSocket': The URL '${e}' is invalid.`);
      }
      if (!g.includes(e.protocol))
        throw new DOMException(`Failed to construct 'WebSocket': The URL's scheme must be either 'ws' or 'wss'. '${e.protocol}' is not allowed.`);
      (Array.isArray(t) || (t = [t]), (t = t.map(String)));
      for (const e of t) if (!f(e)) throw new DOMException(`Failed to construct 'WebSocket': The subprotocol '${e}' is invalid.`);
      a = a || {};
      return new u(e, t, this.worker, a);
    }
    async fetch(e, r) {
      const a = new Request(e, r),
        o = r?.headers || a.headers,
        s = o instanceof Headers ? Object.fromEntries(o) : o,
        n = a.body;
      let c = new URL(a.url);
      if (c.protocol.startsWith('blob:')) {
        const e = await t(c),
          r = new Response(e.body, e);
        return ((r.rawHeaders = Object.fromEntries(e.headers)), r);
      }
      for (let e = 0; ; e++) {
        let t = (
            await this.worker.sendMessage(
              { type: 'fetch', fetch: { remote: c.toString(), method: a.method, headers: s, body: n || void 0 } },
              n ? [n] : []
            )
          ).fetch,
          o = new Response(y.includes(t.status) ? void 0 : t.body, { headers: new Headers(t.headers), status: t.status, statusText: t.statusText });
        ((o.rawHeaders = t.headers), (o.rawResponse = t), (o.finalURL = c.toString()));
        const i = r?.redirect || a.redirect;
        if (!b.includes(o.status)) return o;
        switch (i) {
          case 'follow': {
            const t = o.headers.get('location');
            if (20 > e && null !== t) {
              c = new URL(t, c);
              continue;
            }
            throw new TypeError('Failed to fetch');
          }
          case 'error':
            throw new TypeError('Failed to fetch');
          case 'manual':
            return o;
        }
      }
    }
  }
  (nexusMuxDebug('bare-mux: running v2.1.7 (build c56d286)'),
    (e.BareClient = m),
    (e.BareMuxConnection = class {
      constructor(e) {
        this.worker = new p(e);
      }
      async getTransport() {
        return (await this.worker.sendMessage({ type: 'get' })).name;
      }
      async setTransport(e, t, r) {
        await this.setManualTransport(
          `\n\t\t\tconst { default: BareTransport } = await import("${e}");\n\t\t\treturn [BareTransport, "${e}"];\n\t\t`,
          t,
          r
        );
      }
      async setManualTransport(e, t, r) {
        if ('bare-mux-remote' === e) throw new Error('Use setRemoteTransport.');
        await this.worker.sendMessage({ type: 'set', client: { function: e, args: t } }, r);
      }
      async setRemoteTransport(e, t) {
        const r = new MessageChannel();
        ((r.port1.onmessage = async (t) => {
          const r = t.data.port,
            a = t.data.message;
          if ('fetch' === a.type)
            try {
              (e.ready || (await e.init()),
                await (async function (e, t, r) {
                  const a = await r.request(new URL(e.fetch.remote), e.fetch.method, e.fetch.body, e.fetch.headers, null);
                  if (!d() && a.body instanceof ReadableStream) {
                    const e = new Response(a.body);
                    a.body = await e.arrayBuffer();
                  }
                  a.body instanceof ReadableStream || a.body instanceof ArrayBuffer
                    ? s.call(t, { type: 'fetch', fetch: a }, [a.body])
                    : s.call(t, { type: 'fetch', fetch: a });
                })(a, r, e));
            } catch (e) {
              w(r, e, 'fetch');
            }
          else if ('websocket' === a.type)
            try {
              (e.ready || (await e.init()),
                await (async function (e, t, r) {
                  const [a, o] = r.connect(
                    new URL(e.websocket.url),
                    e.websocket.protocols,
                    e.websocket.requestHeaders,
                    (t) => {
                      s.call(e.websocket.channel, { type: 'open', args: [t] });
                    },
                    (t) => {
                      t instanceof ArrayBuffer
                        ? s.call(e.websocket.channel, { type: 'message', args: [t] }, [t])
                        : s.call(e.websocket.channel, { type: 'message', args: [t] });
                    },
                    (t, r) => {
                      s.call(e.websocket.channel, { type: 'close', args: [t, r] });
                    },
                    (t) => {
                      s.call(e.websocket.channel, { type: 'error', args: [t] });
                    }
                  );
                  ((e.websocket.channel.onmessage = (e) => {
                    'data' === e.data.type ? a(e.data.data) : 'close' === e.data.type && o(e.data.closeCode, e.data.closeReason);
                  }),
                    s.call(t, { type: 'websocket' }));
                })(a, r, e));
            } catch (e) {
              w(r, e, 'websocket');
            }
        }),
          await this.worker.sendMessage({ type: 'set', client: { function: 'bare-mux-remote', args: [r.port2, t] } }, [r.port2]));
      }
      getInnerPort() {
        return this.worker.port;
      }
    }),
    (e.BareWebSocket = u),
    (e.WebSocketFields = n),
    (e.WorkerConnection = p),
    (e.browserSupportsTransferringStreams = d),
    (e.default = m),
    (e.maxRedirects = 20),
    (e.validProtocol = f),
    Object.defineProperty(e, '__esModule', { value: !0 }));
});
//# sourceMappingURL=index.js.map
