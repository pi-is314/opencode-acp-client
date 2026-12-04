/**
 * A PROJECT's worktree list must not name another project's directory.
 *
 * Measured on the owner's web UI: selecting `charon-interface-optimizer` showed the `metabase`
 * conversation among its sessions, while the metabase view looked clean. The route answered
 * `[{ directory: <the bridge's own directory> }]` for EVERY `projectID`, and the app turns this list
 * into the directories a project's session view covers (`projectSessionDirectories` =
 * worktree + worktrees + sandboxes), so metabase leaked into charon — and into charon only, because
 * in metabase's own view the duplicate collapsed.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  for (const dir of dirs.splice(0)) removeDirSync(dir);
});

describe('GET /api/worktree', () => {
  it('does not report the bridge’s own directory as some other project’s worktree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-worktree-'));
    dirs.push(dir);
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: { FAKE_ACP_MODELS: '1' },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const rows = (await (await fetch(`http://${host}:${port}/api/worktree?projectID=proj_other`)).json()) as Array<{
      directory?: string;
    }>;
    // We create no managed worktrees, so the list is empty for every project — and above all it must
    // never contain the bridge's own directory, which is what made a project view show foreign rows.
    expect(rows).toEqual([]);
  });
});
