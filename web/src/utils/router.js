export const TOP_LEVEL_ROUTES = Object.freeze(['create', 'templates', 'mods', 'audit']);
export const DETAIL_TABS = Object.freeze(['overview', 'saves', 'configuration', 'backups', 'mods', 'updates']);

const SERVER_ROUTE_RE = /^\/servers\/([a-f0-9]{64})(?:\/([a-z]+))?$/i;
const SERVER_ID_RE = /^[a-f0-9]{64}$/i;

function normalizePathname(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return '/';
  if (pathname.length > 1) return pathname.replace(/\/+$/, '') || '/';
  return '/';
}

/** Parse a URL pathname into SPA navigation state, falling back safely to overview. */
export function parseRoute(pathname) {
  const clean = normalizePathname(pathname);
  const segment = clean.slice(1);
  if (TOP_LEVEL_ROUTES.includes(segment)) {
    return { nav: segment, selectedServerId: null, detailTab: 'overview' };
  }
  const serverMatch = SERVER_ROUTE_RE.exec(clean);
  if (serverMatch) {
    const selectedServerId = serverMatch[1].toLowerCase();
    const rawTab = serverMatch[2] ? serverMatch[2].toLowerCase() : 'overview';
    const detailTab = DETAIL_TABS.includes(rawTab) ? rawTab : 'overview';
    return { nav: 'detail', selectedServerId, detailTab };
  }
  return { nav: 'servers', selectedServerId: null, detailTab: 'overview' };
}

/** Build the canonical URL pathname for an SPA navigation state. */
export function buildRoutePath({ nav, selectedServerId, detailTab = 'overview' } = {}) {
  if (TOP_LEVEL_ROUTES.includes(nav)) return `/${nav}`;
  if (nav === 'detail' && typeof selectedServerId === 'string' && SERVER_ID_RE.test(selectedServerId)) {
    const id = selectedServerId.toLowerCase();
    const tab = DETAIL_TABS.includes(detailTab) ? detailTab : 'overview';
    return tab === 'overview' ? `/servers/${id}` : `/servers/${id}/${tab}`;
  }
  return '/';
}
