import { describe, expect, it } from 'vitest';
import { AUTH_COOKIE, authCookieHeader, cookieMatches, cookieToken, cookieValue, passwordAccepted, passwordRequiredFor } from '../src/web-proxy.js';

const request = (headers: Record<string, string> = {}, url = '/api/info') =>
  ({ url, headers, socket: { remoteAddress: '10.1.2.3' } }) as never;

const token = (password: string): string => Buffer.from(`opencode:${password}`).toString('base64');

describe('a pairing link signs a browser in past the first request', () => {
  // ★ Reported: opening `https://…/?auth_token=…` worked, then the page's own `/api/*` calls came
  // back 401 + WWW-Authenticate and the browser asked for an account and password — the token link
  // "still prompts". The accepted token is now handed back as a cookie, so later requests carry it.
  it('accepts the token as a query parameter, a Basic header, or the cookie', () => {
    expect(passwordAccepted(request({}, `/?auth_token=${token('s3cret')}`), 's3cret')).toBe(true);
    expect(passwordAccepted(request({ authorization: `Basic ${token('s3cret')}` }), 's3cret')).toBe(true);
    expect(passwordAccepted(request({ cookie: `${AUTH_COOKIE}=${token('s3cret')}` }), 's3cret')).toBe(true);
  });

  it('refuses a cookie carrying another password, and a missing one', () => {
    expect(passwordAccepted(request({ cookie: `${AUTH_COOKIE}=${token('nope')}` }), 's3cret')).toBe(false);
    expect(passwordAccepted(request({ cookie: `${AUTH_COOKIE}=not-base64!!` }), 's3cret')).toBe(false);
    expect(passwordAccepted(request(), 's3cret')).toBe(false);
  });

  it('accepts the token a cached page carries in its Referer', () => {
    // ★ A page served from the service worker cache never hits the bridge, so the `?auth_token=`
    // navigation that would set the cookie never happens; the sub-requests then arrive bare, which
    // is exactly the "every /api/event is 401" report. The same-origin Referer still carries the
    // token, so it counts as a credential — it is the same secret, presented differently.
    expect(
      passwordAccepted(request({ referer: `https://host:12305/?auth_token=${token('s3cret')}` }), 's3cret'),
    ).toBe(true);
    expect(
      passwordAccepted(request({ referer: `https://host:12305/?auth_token=${token('wrong')}` }), 's3cret'),
    ).toBe(false);
    expect(passwordAccepted(request({ referer: 'https://host:12305/api/info' }), 's3cret')).toBe(false);
  });

  it('reads the token out of a cookie header with several entries', () => {
    expect(cookieToken(request({ cookie: `a=1; ${AUTH_COOKIE}=${token('s3cret')}; b=2` }))).toBe('s3cret');
  });

  it('marks the cookie Secure behind TLS and leaves it off over plain HTTP', () => {
    const https = authCookieHeader(request({ 'x-forwarded-proto': 'https' }), 'abc');
    expect(https).toContain('; Secure');
    expect(https).toContain('HttpOnly');
    expect(https).toContain('SameSite=Strict');
    expect(authCookieHeader(request(), 'abc')).not.toContain('; Secure');
  });

  it('mints a cookie from the secret, so it outlives a password rotation', () => {
    // ★ Reported: "Command+R and every request 401s", with `cookie=yes` in the log — the browser held
    // a cookie minted for an older password and the cached page never refreshed it. A cookie derived
    // from a stable secret cannot go stale that way: same request, rotpated password, still accepted.
    const secret = 'a'.repeat(64);
    const minted = cookieValue(secret);
    const header = `cookie: ${AUTH_COOKIE}=${minted}`;
    expect(cookieMatches(request({ cookie: header.slice('cookie: '.length) }), secret)).toBe(true);
    expect(cookieMatches(request({ cookie: header.slice('cookie: '.length) }), 'b'.repeat(64))).toBe(false);
    expect(cookieMatches(request({ cookie: `${AUTH_COOKIE}=not-the-hmac` }), secret)).toBe(false);
    expect(cookieMatches(request(), secret)).toBe(false);
    // And it is NOT the password token: the two credentials are independent by construction.
    expect(minted).not.toBe(token('s3cret'));
  });

  it('still demands a credential from a non-loopback caller without any of the three', () => {
    expect(passwordRequiredFor({ path: '/api/info', password: 's3cret', remoteAddress: '10.1.2.3' })).toBe(true);
  });
});
