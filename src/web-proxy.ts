import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import * as http from 'node:http';
import * as https from 'node:https';

/**
 * Serving the opencode web UI from the bridge's own origin.
 *
 * The web UI and the desktop are the same client: both resolve their API as `location.origin`, and
 * the bundle's CSP is `connect-src 'self'`. A page served from one origin therefore cannot be
 * pointed at an API on another — no setting, no CORS, nothing. So the page has to come from the
 * bridge, and the bridge does not contain one: it is a compiled bundle that changes with every
 * opencode release, and shipping a copy would pin this package to one of them.
 *
 * The bundle is instead borrowed from a real `opencode serve` and re-served here, which is what
 * `WebProxy` does. Everything under `/api/` is OURS and is never proxied — that is the whole point
 * of the product; only static bytes are taken from the helper. `docs/WEB-UI.md` records the
 * measurements behind each decision.
 */

/** Headers the browser needs back verbatim; everything else is decided by the bridge. */
const PASS_THROUGH = [
  'content-type',
  'content-encoding',
  'content-language',
  'cache-control',
  'etag',
  'last-modified',
  'content-length',
];

/**
 * What a request for the page itself answers when the helper cannot be reached.
 *
 * ★ A missing helper must not take the bridge down: the TUI and desktop clients on this bridge
 * never asked for a web UI, and the proxy is the only part of it that depends on another process.
 */
export const HELPER_UNREACHABLE =
  'The bridge cannot reach the opencode server that serves the web UI.\n\n' +
  'The bridge starts one automatically; check that opencode v2 is installed and that OPENCODE_BIN\n' +
  'points at it, then retry.\n';

export interface WebProxyOptions {
  /** Base URL of a running `opencode serve`, e.g. `http://127.0.0.1:4096`. */
  readonly base: string;
  /** Seconds to wait for the helper before giving up on one request. */
  readonly timeoutMs?: number;
}

/**
 * Fetch a static asset from the helper and write it to the bridge's response.
 *
 * Returns the upstream status so the caller can log it; the body is already sent. The bridge keeps
 * no cache: asset filenames are content-hashed, so the helper's own `cache-control` is the only
 * caching that matters, and a cached copy here would survive an opencode upgrade and mix two
 * builds in one page.
 */
export async function forwardStatic(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  options: WebProxyOptions,
): Promise<number> {
  const url = new URL(request.url ?? '/', 'http://placeholder');
  let target: URL;
  try {
    target = new URL(url.pathname + url.search, options.base);
  } catch {
    // A malformed helper base is caught at startup; this is the belt-and-braces path so a bad
    // value can never throw out of a request handler.
    response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`${HELPER_UNREACHABLE}\n(the helper base ${JSON.stringify(options.base)} is not a URL)\n`);
    return 502;
  }
  const client = target.protocol === 'https:' ? https : http;

  return await new Promise<number>((resolve) => {
    const upstream = client.request(
      target,
      {
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        // The helper is on loopback and has no password; the browser's credentials belong to the
        // BRIDGE and must not leak to it. Only the path and cache/encoding negotiation headers are
        // forwarded, never `authorization` or `cookie`.
        headers: {
          accept: String(request.headers.accept ?? '*/*'),
          ...(typeof request.headers['if-none-match'] === 'string'
            ? { 'if-none-match': request.headers['if-none-match'] }
            : {}),
          ...(typeof request.headers['accept-encoding'] === 'string'
            ? { 'accept-encoding': request.headers['accept-encoding'] }
            : {}),
        },
        timeout: options.timeoutMs ?? 15_000,
      },
      (answer) => {
        const status = answer.statusCode ?? 502;
        const headers: Record<string, string> = {};
        for (const name of PASS_THROUGH) {
          const value = answer.headers[name];
          // A compressed body must stay compressed and keep its encoding header; anything else we
          // hand over with the length the helper reported, so browsers get an honest answer.
          if (typeof value === 'string') headers[name] = value;
        }
        // The helper sets `content-security-policy` with `connect-src 'self'`; the page is served
        // from OUR origin, so 'self' already covers our API — nothing to rewrite.
        const csp = answer.headers['content-security-policy'];
        if (typeof csp === 'string') headers['content-security-policy'] = csp;
        const xfo = answer.headers['x-content-type-options'];
        if (typeof xfo === 'string') headers['x-content-type-options'] = xfo;
        response.writeHead(status, headers);
        answer.pipe(response);
        answer.on('end', () => resolve(status));
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('helper timed out')));
    upstream.on('error', (error) => {
      // ★ One line of text, not a stack trace: this is read in a browser.
      if (!response.headersSent) {
        response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(`${HELPER_UNREACHABLE}\n(${String(error)})`);
      }
      resolve(502);
    });
    upstream.end();
  });
}

/**
 * Whether a password satisfies the bridge's own authentication.
 *
 * Two forms, both of which the web UI already uses against a real `opencode serve`
 * (`packages/server/src/middleware/authorization.ts`): `Authorization: Basic <base64>` and
 * `?auth_token=<the same base64>`. Accepting both means a bundle that works against opencode works
 * here unchanged — and the pair link the UI writes is just the query form.
 *
 * ★ Constant-time-ish comparison: same-length strings compared with a fold that does not
 * short-circuit. This is a loopback tool, not a hardened daemon, but a password compared with `===`
 * is the kind of thing that gets copied into somewhere that matters.
 */
export function passwordAccepted(request: http.IncomingMessage, password: string): boolean {
  return presentedCredentials(request).some((presented) => equalsSecret(presented, password));
}

/** Every password-shaped credential a request presents, across all supported transports. */
function presentedCredentials(request: http.IncomingMessage): string[] {
  const values: string[] = [];
  const url = new URL(request.url ?? '/', 'http://placeholder');
  const query = url.searchParams.get('auth_token');
  if (query) {
    const decoded = decodeBase64(query);
    if (decoded !== undefined) values.push(decoded.slice(decoded.indexOf(':') + 1));
  }
  const referer = refererToken(request);
  if (referer !== undefined) values.push(referer);
  const cookie = cookieToken(request);
  if (cookie !== undefined) values.push(cookie);
  const match = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? '');
  if (match?.[1]) {
    const decoded = decodeBase64(match[1]);
    if (decoded !== undefined) values.push(decoded.slice(decoded.indexOf(':') + 1));
  }
  return values;
}

function equalsSecret(presented: string, expected: string): boolean {
  if (presented.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= presented.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * The token carried by the session cookie this bridge sets after a `?auth_token=` link is accepted.
 *
 * HttpOnly + SameSite=Strict + Secure when the request arrived over TLS: the value is the same
 * `base64("opencode:<password>")` the pairing link carries, so nothing new is trusted — it just
 * survives past the first navigation.
 */
export const AUTH_COOKIE = 'oc_acp_auth';

export function cookieToken(request: http.IncomingMessage): string | undefined {
  const header = request.headers.cookie ?? '';
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== AUTH_COOKIE) continue;
    const value = part.slice(at + 1).trim();
    if (value.length === 0) return undefined;
    const decoded = decodeBase64(value);
    if (decoded === undefined) return undefined;
    return decoded.slice(decoded.indexOf(':') + 1);
  }
  return undefined;
}


/**
 * The value the session cookie carries: an HMAC of a fixed label under a secret that lives in the
 * bridge's state directory. ★ It is deliberately NOT derived from the password.
 *
 * Measured on the owner's host: the browser kept presenting a cookie minted for an older password,
 * the page (served from the service worker's cache) never received the fresh `Set-Cookie`, and a
 * hard reload then answered `401 … cookie=yes` for every API call while the pairing token itself was
 * valid. Clearing the cookie on 401 helped only after the page happened to reach the server. A
 * password-independent cookie cannot go stale that way: it survives password rotation, browser
 * reloads and a cached shell, and it is still revocable (delete the secret file, or rotate the
 * password and the cookie stays valid — remove the file to invalidate everything).
 */
export function cookieValue(secret: string): string {
  return createHmac('sha256', secret).update('oc_acp_auth:v1').digest('base64url');
}

/** Does this request carry a cookie minted from `secret`? Constant-time, length-guarded. */
export function cookieMatches(request: http.IncomingMessage, secret: string): boolean {
  const header = request.headers.cookie ?? '';
  const expected = Buffer.from(cookieValue(secret));
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== AUTH_COOKIE) continue;
    const value = Buffer.from(part.slice(at + 1).trim());
    if (value.length === expected.length && timingSafeEqual(value, expected)) return true;
  }
  return false;
}

/** `Set-Cookie` for a request that just proved it holds the token. */
export function authCookieHeader(request: http.IncomingMessage, token: string): string {
  const secure = request.headers['x-forwarded-proto'] === 'https' || Boolean((request.socket as { encrypted?: boolean }).encrypted);
  // Match upstream's 400-day session lifetime. The old one-day cookie made a
  // session URL (for example /server/<server>/session/<id>) fail on the next
  // day's refresh even though the pairing link was still valid; a Secure flag
  // is only an attribute, so the browser keeps sending this cookie over HTTPS.
  return `${AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${secure ? '; Secure' : ''}`;
}

/** The token returned by GET /auth/connect/:code (a stable session credential, not the raw password). */
export function pairingToken(secret: string): string {
  return createHmac('sha256', secret).update('oc_acp_pairing:v1').digest('base64url');
}

/**
 * Whether a request carries a valid bridge credential: the configured web password, the
 * pairing token, a session cookie, or an auth_token/referer token. The pairing token lets
 * opencode v2.1-v2.6's /api/pair + /auth/connect flow work without exposing the raw
 * password, while older `?auth_token=` pairing links keep working unchanged.
 */
export function credentialAccepted(
  request: http.IncomingMessage,
  password: string,
  secret?: string,
): boolean {
  const candidates = presentedCredentials(request);
  if (candidates.some((presented) => equalsSecret(presented, password))) return true;
  if (!secret) return false;
  const token = pairingToken(secret);
  return candidates.some((presented) => equalsSecret(presented, token));
}

function decodeBase64(input: string): string | undefined {
  try {
    return Buffer.from(input, 'base64').toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * Whether a request came from this machine.
 *
 * The TUI and the desktop connect over loopback and send no credentials; requiring one of them
 * would break every existing setup. The moment the bridge accepts another machine the page can be
 * reached by anything that can route to the port, and that is where a password has to be demanded.
 * The same line `--bridge-host` already draws.
 */
/**
 * Does this request need the password?
 *
 * ★ The rule, in one place so it can be tested without a network: a request needs the password when
 * one is configured, the path is the agent's API (`/api/*`), and the caller is not the machine
 * itself. Static assets never need it — the page has to be able to paint its own sign-in screen.
 *
 * Measured why this exists as a function rather than inline: the check was only inside the page
 * handler, so `/api/*` answered `200` to any machine that could reach the port while the HTML asked
 * for a password. A unit test over this function cannot regress that again without failing here.
 */
export function passwordRequiredFor(input: {
  path: string;
  password?: string;
  remoteAddress?: string;
}): boolean {
  if (!input.password) return false;
  if (!input.path.startsWith('/api/')) return false;
  return !isLoopbackHost(input.remoteAddress ?? '');
}

/**
 * Is this address the machine itself?
 *
 * ★ opencode's own predicate, mirrored deliberately: `packages/cli/src/services/service-urls.ts`
 * after upstream `775010069b` ("fix(cli): correctly identify localhost loopback URLs"). Its rule —
 * `localhost`, `*.localhost`, a trailing dot, `::1`, `[::1]`, and ANY `127.*` IPv4 (not just
 * `.0.1`) — is the one the password boundary is drawn on, so it must not be re-invented here:
 * a `127.0.0.2` connection is local to opencode and would need a password here, which is this
 * project's definition of a defect (a behaviour that differs from native opencode).
 *
 * The `::ffff:` prefix is stripped first: a socket that reached us over IPv4-mapped IPv6 reports
 * `::ffff:127.0.0.1`, which the string-compare version happened to cover and the general one
 * would not.
 */
export function isLoopbackHost(address: string): boolean {
  const normalized = address
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .replace(/^::ffff:/i, '');
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized === '::1') return true;
  return isIP(normalized) === 4 && normalized.startsWith('127.');
}

export function isLoopback(request: http.IncomingMessage): boolean {
  return isLoopbackHost(request.socket.remoteAddress ?? '');
}

/** The `?auth_token=` of a same-origin `Referer` (a cached page's sub-requests carry it). */
export function refererToken(request: http.IncomingMessage): string | undefined {
  const referer = request.headers.referer;
  if (typeof referer !== 'string' || referer.length === 0) return undefined;
  let url: URL;
  try {
    url = new URL(referer);
  } catch {
    return undefined;
  }
  const token = url.searchParams.get('auth_token');
  if (!token) return undefined;
  const decoded = decodeBase64(token);
  return decoded === undefined ? undefined : decoded.slice(decoded.indexOf(':') + 1);
}
