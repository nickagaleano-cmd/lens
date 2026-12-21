// Diagnostics for the hidden debug panel (triple-tap the top bar): a small
// in-memory log plus the latest status of the AI, the GPU and the editor.
// Nothing here leaves the phone.
const MAX = 150;
export const diag = { log: [], state: {}, listeners: new Set() };

const fmt = v => (v instanceof Error ? `${v.name}: ${v.message}` : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function dlog(area, msg, data) {
  const e = { t: Math.round(performance.now()), area, msg: data === undefined ? msg : `${msg} ${fmt(data)}` };
  diag.log.push(e);
  if (diag.log.length > MAX) diag.log.shift();
  diag.listeners.forEach(f => f(e));
}
export function dset(key, value) {
  diag.state[key] = value;
  diag.listeners.forEach(f => f(null));
}

// test hooks read this
window.__diag = diag;
