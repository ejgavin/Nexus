// Keep upstream headers and the proxied page identity aligned, regardless of
// the browser used to open Nexus.
export const NEXUS_PROXY_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';

const USER_AGENT_HEADER = /^(?:user-agent|sec-ch-ua(?:-.+)?)$/i;
const PROXY_UA_HEADERS = Object.freeze({
  'User-Agent': NEXUS_PROXY_USER_AGENT,
  'Sec-CH-UA': '"Google Chrome";v="155", "Chromium";v="155", "Not_A Brand";v="99"',
  'Sec-CH-UA-Mobile': '?0',
  'Sec-CH-UA-Platform': '"Windows"',
  'Sec-CH-UA-Platform-Version': '"10.0.0"',
  'Sec-CH-UA-Arch': '"x86"',
  'Sec-CH-UA-Bitness': '"64"',
  'Sec-CH-UA-Model': '""',
  'Sec-CH-UA-Full-Version': '"155.0.0.0"',
  'Sec-CH-UA-Full-Version-List': '"Google Chrome";v="155.0.0.0", "Chromium";v="155.0.0.0", "Not_A Brand";v="99.0.0.0"',
});

export function withNexusProxyUserAgent(input) {
  const headers = input instanceof Headers
    ? Object.fromEntries(input.entries())
    : Array.isArray(input)
      ? Object.fromEntries(input)
      : { ...(input || {}) };

  for (const name of Object.keys(headers)) {
    if (USER_AGENT_HEADER.test(name)) delete headers[name];
  }
  return Object.assign(headers, PROXY_UA_HEADERS);
}
