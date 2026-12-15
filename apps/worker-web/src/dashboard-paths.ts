/**
 * Normalized route patterns owned by the `@baymutt/web` SPA (`apps/web/src/routes/`).
 * `*` matches a single dynamic path segment (such as `$slug` or `$id`); static segments match
 * case-insensitively to match TanStack Router's default behaviour.
 */
export const DASHBOARD_ROUTE_PATTERNS = [
  '/account',
  '/orgs',
  '/orgs/*',
  '/orgs/*/activity',
  '/orgs/*/ask/*',
  '/orgs/*/asks',
  '/orgs/*/bin',
  '/orgs/*/environments',
  '/orgs/*/environments/*',
  '/orgs/*/keys',
  '/pair',
  '/recover',
  '/signin',
  '/signup',
] as const;

const PARSED_PATTERNS: readonly (readonly string[])[] = DASHBOARD_ROUTE_PATTERNS.map(pattern =>
  pattern.slice(1).split('/'),
);

/** No dashboard page has a dot in its last segment; every built asset file does. */
const isFilePath = (pathname: string): boolean =>
  pathname.slice(pathname.lastIndexOf('/')).includes('.');

/**
 * Whether `pathname` matches a client-routed dashboard route (`/_shell.html`).
 * Unknown paths return `false` so Workers Static Assets answers a real `404` instead of a soft-404.
 */
export const isDashboardPath = (pathname: string): boolean => {
  if (isFilePath(pathname)) return false;
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (!trimmed.startsWith('/') || trimmed === '/') return false;
  const segments = trimmed.slice(1).split('/');
  if (segments.some(segment => segment.length === 0)) return false;
  return PARSED_PATTERNS.some(
    pattern =>
      pattern.length === segments.length &&
      pattern.every(
        (expected, index) => expected === '*' || expected === segments[index]?.toLowerCase(),
      ),
  );
};
