// Read-only, bounded UMP diagnostics. No payloads, cookies, signed URLs or
// protection tokens are retained. Framing reference: LuanRT/googlevideo's
// UmpReader and video_streaming proto definitions (MIT).
export function createUmpObserver(report) {
  let header = [], type = null, remaining = 0, control = [], parts = 0, stopped = false;
  const counts = {};
  function integer() {
    if (!header.length) return null;
    const first = header[0], size = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
    if (header.length < size) return null;
    let value = size === 5 ? 0 : first & (size === 1 ? 127 : (1 << (8 - size)) - 1);
    for (let i = 1; i < size; i++) value += header[i] * 2 ** (size === 5 ? 8 * (i - 1) : 8 * (i - 1) + 8 - size);
    header = [];
    return value;
  }
  function codeField(wanted) {
    let i = 0;
    function varint() { let n = 0, shift = 0; while (i < control.length && shift < 35) { const b = control[i++]; n += (b & 127) * 2 ** shift; if (!(b & 128)) return n; shift += 7; } return null; }
    while (i < control.length) {
      const tag = varint(); if (tag === null) break;
      if ((tag & 7) === 0) { const value = varint(); if ((tag >>> 3) === wanted) return value; }
      else if ((tag & 7) === 2) { const length = varint(); if (length === null) break; i += length; }
      else break;
    }
    return null;
  }
  function completePart() {
    counts[type] = (counts[type] || 0) + 1;
    if (type === 58) report('protection-status', { status: codeField(1) });
    if (type === 44) report('server-error', { code: codeField(2) });
    if (type === 46) report('reload-requested', {});
    type = null; control = []; parts++;
    if (parts >= 2048) stopped = true;
  }
  return {
    feed(bytes) {
      for (let i = 0; i < bytes.length && !stopped;) {
        if (remaining) {
          const size = Math.min(remaining, bytes.length - i);
          if ((type === 44 || type === 58) && control.length < 256) {
            const end = i + Math.min(size, 256 - control.length);
            for (let j = i; j < end; j++) control.push(bytes[j]);
          }
          i += size; remaining -= size;
          if (!remaining) completePart();
        } else {
          header.push(bytes[i++]);
          const value = integer();
          if (value === null) continue;
          if (type === null) type = value;
          else { remaining = value; if (!remaining) completePart(); }
        }
      }
    },
    finish() { report('summary', { parts, partCounts: { ...counts }, incomplete: !!remaining || !!header.length, capped: stopped }); },
  };
}
