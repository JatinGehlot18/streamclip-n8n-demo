// Small DOM/formatting helpers shared by every view module.

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(attrs).forEach(([key, value]) => {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  });
  (Array.isArray(children) ? children : [children]).forEach((child) => {
    if (child == null) return;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  });
  return node;
}

export function toFileUrl(p) {
  if (!p) return null;
  const normalized = p.replace(/\\/g, '/');
  return `file:///${normalized.replace(/^\/+/, '')}`;
}

export function formatTimestamp(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatMinutesSeconds(totalSec) {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// A job's `url` field doubles as a local file path for jobs submitted via "select a
// recorded video" (see resolve_source() in common.py) — its videoId is just a stable
// hash in that case, not meaningful to show, so show the original filename instead.
export function formatJobTitle(job) {
  if (job.platform === 'local') {
    const base = job.url.replace(/\\/g, '/').split('/').pop();
    return base || job.url;
  }
  return job.videoId ? `${job.platform || ''} · ${job.videoId}` : job.url;
}
