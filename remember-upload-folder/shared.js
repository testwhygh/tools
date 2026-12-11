// Shared utilities for URL granularity matching and picker ID generation.
// Used by popup.js and mirrored in content-main.js (MAIN world).

const DEFAULT_SETTINGS = {
  enabled: true,
  defaultGranularity: 'full_hash', // 'path' | 'full' | 'full_hash' | 'origin'
  siteOverrides: {} // { [origin]: 'path' | 'full' | 'full_hash' | 'origin' | 'disabled' }
};

function getEffectiveGranularity(settings, origin) {
  const s = settings || DEFAULT_SETTINGS;
  if (!s.enabled) return 'disabled';
  if (s.siteOverrides && s.siteOverrides[origin]) {
    return s.siteOverrides[origin];
  }
  return s.defaultGranularity || 'full_hash';
}

function computeMatchKey(urlString, granularity) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    return urlString;
  }

  const normalizedPath = u.pathname.length > 1 && u.pathname.endsWith('/')
    ? u.pathname.slice(0, -1)
    : u.pathname;

  switch (granularity) {
    case 'origin':
      return u.origin;
    case 'full':
      return u.origin + normalizedPath + u.search;
    case 'full_hash':
      return u.origin + normalizedPath + u.search + u.hash;
    case 'path':
    default:
      return u.origin + normalizedPath;
  }
}

// Deterministic, collision-resistant 32-char-safe ID matching /^[a-zA-Z0-9_-]{1,32}$/
function hashToPickerId(key) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i + 1) * 31);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(36).padStart(7, '0');
  const p2 = (h2 >>> 0).toString(36).padStart(7, '0');
  return 'ruf_' + p1 + '_' + p2;
}
