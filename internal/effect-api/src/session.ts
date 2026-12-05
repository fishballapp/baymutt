import * as HttpApiSecurity from 'effect/http-api/HttpApiSecurity';
import * as OpenApi from 'effect/http-api/OpenApi';

/**
 * A dashboard's Better Auth session cookie. The worker pins Better Auth to its `__Secure-` cookie
 * name in every environment (`advanced.useSecureCookies`), so this one name matches.
 */
export const BetterAuthSessionSecurity = HttpApiSecurity.apiKey({
  in: 'cookie',
  key: '__Secure-better-auth.session_token',
}).pipe(HttpApiSecurity.annotate(OpenApi.Description, 'The dashboard’s session cookie.'));
