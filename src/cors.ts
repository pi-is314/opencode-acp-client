// ★ Mirror of opencode v2.5.0's `packages/server/src/cors.ts` — deliberately an allowlist, not `*`.
//
// The desktop renderer is a page (`oc://renderer`), so its `/api/*` fetches are cross-origin and
// need CORS; the TUI and the bridge's own page are not. A wildcard would let ANY website the user
// visits read (and, for password-less loopback bridges, act through) this API. Upstream allows
// exactly these origins plus whatever `cors`/`--cors` names, and refuses everything else as a
// cross-site request; the same rule is applied here, before the password gate.
const opencodeOrigin = /^https:\/\/([a-z0-9-]+\.)*opencode\.ai$/;

export function isAllowedCorsOrigin(input: string | undefined, cors?: readonly string[]): boolean {
  if (!input) return true;
  if (input.startsWith('http://localhost:')) return true;
  if (input.startsWith('http://127.0.0.1:')) return true;
  if (input.startsWith('oc://renderer')) return true;
  if (
    input === 'tauri://localhost' ||
    input === 'http://tauri.localhost' ||
    input === 'https://tauri.localhost'
  ) {
    return true;
  }
  if (opencodeOrigin.test(input)) return true;
  return cors?.includes(input) ?? false;
}

/** A request is same-site when its Origin names the host it was sent to (the web UI does this). */
export function isAllowedRequestOrigin(
  input: string | undefined,
  host: string | undefined,
  cors?: readonly string[],
): boolean {
  if (!input) return true;
  if (host && sameHost(input, host)) return true;
  return isAllowedCorsOrigin(input, cors);
}

function sameHost(origin: string, host: string): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
