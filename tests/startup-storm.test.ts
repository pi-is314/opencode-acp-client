import { get as httpGet, type IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { AcpClient } from '../src/acp/client.js';
import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const servers: BridgeServer[] = [];
const tempDirs: string[] = [];

function subscribe(url: string): {
  events: Array<{ id?: string; type: string; data: unknown; location?: unknown }>;
  ready: Promise<void>;
  close: () => void;
} {
  const events: Array<{ id?: string; type: string; data: unknown; location?: unknown }> = [];
  let buffer = '';
  let response: IncomingMessage | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const request = httpGet(`${url}/api/event`, (incoming) => {
    response = incoming;
    markReady();
    incoming.setEncoding('utf8');
    incoming.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (line) {
          try {
            events.push(JSON.parse(line.slice(6)) as { type: string; data: unknown });
          } catch {
            /* partial frame */
          }
        }
        index = buffer.indexOf('\n\n');
      }
    });
  });
  request.on('error', () => {});

  return {
    events,
    ready,
    close() {
      response?.destroy();
      request.destroy();
    },
  };
}

async function withTempSessionMap(
  prefix: string,
  sessionCount: number,
  options: { mode?: string },
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const mapPath = join(dir, 'sessions.json');
  const entries: Record<string, unknown> = {};
  const now = Date.now();
  for (let i = 0; i < sessionCount; i++) {
    entries[`ses_storm_${i}`] = {
      acpSessionId: `agent-storm-${i}`,
      directory: dir,
      ...(options.mode ? { mode: options.mode } : {}),
      agent: { command: process.execPath, args: [FAKE_AGENT] },
      updatedAt: now - i * 1000,
    };
  }
  writeFileSync(mapPath, JSON.stringify(entries));
  const prevMap = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
  process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
  try {
    await fn(dir);
  } finally {
    if (prevMap === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = prevMap;
  }
}

async function waitForLog(logs: readonly string[], needle: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (logs.some((line) => line.includes(needle))) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for log containing: ${needle}`);
}

function syntheticEventsFor(
  events: ReadonlyArray<{ id?: string; type: string; data: unknown; location?: unknown }>,
  sessionId: string,
): Array<{ id?: string; type: string; data: unknown; location?: unknown }> {
  return events.filter(
    (e) =>
      e.type === 'session.synthetic' &&
      (e.data as { sessionID?: string } | undefined)?.sessionID === sessionId,
  );
}

afterEach(async () => {
  while (servers.length) {
    await servers.pop()?.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('startup multi-tab load storm hygiene', () => {
  it('fixes AcpClient listener leaks, MaxListenersExceededWarning, and N+1 log multiplication across >15 pooled sessions', async () => {
    const sessionCount = 16;
    const warnings: Error[] = [];
    const onWarning = (w: Error): void => {
      warnings.push(w);
    };
    process.on('warning', onWarning);

    try {
      await withTempSessionMap('oac-storm-leaks-', sessionCount, {}, async (dir) => {
        const logs: string[] = [];
        const server = new BridgeServer({
          command: process.execPath,
          args: [FAKE_AGENT],
          directory: dir,
          port: 0,
          env: {
            FAKE_ACP_MODELS: '1',
            FAKE_ACP_MODES: '1',
            FAKE_ACP_CAPS_LOAD_SESSION: '1',
            FAKE_ACP_REPLAY_ON_LOAD: '1',
          },
          onLog: (line) => logs.push(line),
        });
        servers.push(server);
        const { host, port } = await server.listen();
        const base = `http://${host}:${port}`;

        for (let i = 0; i < sessionCount; i++) {
          const adopted = await fetch(`${base}/api/session/ses_storm_${i}`);
          expect(adopted.status).toBe(200);
          const res = await fetch(`${base}/api/session/ses_storm_${i}/message`);
          expect(res.status).toBe(200);
          const body = (await res.json()) as { data: unknown[] };
          expect(body.data.length).toBeGreaterThan(0);
        }

        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(warnings.filter((w) => w.name === 'MaxListenersExceededWarning')).toEqual([]);

        const pools = (server as unknown as { pools: Map<string, AcpClient> }).pools;
        expect(pools.size).toBe(1);
        const pooledAgent = [...pools.values()][0]!;
        expect(pooledAgent.listenerCount('update')).toBe(1);
        expect(pooledAgent.listenerCount('child')).toBe(1);
        expect(pooledAgent.listenerCount('log')).toBe(1);
        expect(pooledAgent.listenerCount('exit')).toBe(1);

        // A single log event must produce exactly 1 log line (not N or N+1) and never double `[acp]`.
        const beforeCount = logs.length;
        pooledAgent.emit('log', '[acp] single-diagnostic-line');
        pooledAgent.emit('log', 'plain-diagnostic-line');
        expect(logs.slice(beforeCount)).toEqual(['[acp] single-diagnostic-line', '[acp] plain-diagnostic-line']);

        // Unpooled AcpClient with existing onLog must also keep exactly 1 log listener when attached.
        const unpooledLogs: string[] = [];
        const unpooled = new AcpClient({
          command: process.execPath,
          args: [FAKE_AGENT],
          cwd: dir,
          onLog: (line) => unpooledLogs.push(line),
        });
        try {
          (server as unknown as { wireAgentLogging: (agent: AcpClient) => void }).wireAgentLogging(unpooled);
          expect(unpooled.listenerCount('log')).toBe(1);
          expect(unpooled.listenerCount('exit')).toBe(1);
          unpooled.emit('log', 'unpooled-once');
          expect(unpooledLogs).toContain('unpooled-once');
          expect(unpooledLogs.filter((l) => l === 'unpooled-once')).toHaveLength(1);
        } finally {
          await unpooled.dispose();
        }

        // Closing the server logs exit at most once per connection.
        const beforeExitCount = logs.length;
        await server.close();
        const exitLogs = logs.slice(beforeExitCount).filter((line) => line.includes('agent exited code='));
        expect(exitLogs).toHaveLength(1);
      });
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('deduplicates unchanged model.updated, agent.updated, and command.updated SSE events and fires again on genuine change', async () => {
    const sessionCount = 5;
    // Sticky mode 'auto' across all sessions reproduces agy's session/load starting in 'default'
    // followed by reconcileSessionMode restoring 'auto' on every tab.
    await withTempSessionMap('oac-storm-sse-', sessionCount, { mode: 'auto' }, async (dir) => {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_MODES: '1',
          FAKE_ACP_COMMANDS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_EXTRA_FOR_SESSION: 'agent-storm-4',
        },
        onLog: () => {},
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      const stream = subscribe(base);
      await stream.ready;
      try {
        // Replay sessions 0..3 with identical models, modes, and commands.
        for (let i = 0; i < 4; i++) {
          const adopted = await fetch(`${base}/api/session/ses_storm_${i}`);
          expect(adopted.status).toBe(200);
          const msgRes = await fetch(`${base}/api/session/ses_storm_${i}/message`);
          expect(msgRes.status).toBe(200);
        }
        await new Promise((resolve) => setTimeout(resolve, 40));

        const countType = (type: string) => stream.events.filter((e) => e.type === type).length;
        expect(countType('model.updated')).toBe(1);
        expect(countType('agent.updated')).toBe(1);
        expect(countType('command.updated')).toBe(1);

        // Now load session 4, which genuinely adds an extra model, mode, and command.
        const adoptedExtra = await fetch(`${base}/api/session/ses_storm_4`);
        expect(adoptedExtra.status).toBe(200);
        const msgExtra = await fetch(`${base}/api/session/ses_storm_4/message`);
        expect(msgExtra.status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 40));

        expect(countType('model.updated')).toBe(2);
        expect(countType('agent.updated')).toBe(2);
        expect(countType('command.updated')).toBe(2);
      } finally {
        stream.close();
      }
    });
  });

  it('prioritizes the focused/lastViewed session ahead of queued background prefetches in readLoad while staying single-flight', async () => {
    await withTempSessionMap('oac-storm-prio-', 4, {}, async (dir) => {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          // ★ 1500 ms, not 200: this test promotes a tab to the front of the prefetch QUEUE, which is
          // only possible while an earlier load is still in flight. At 200 ms a loaded Windows VM
          // finished load 0 (and started 1) before the promotion round-trip landed, so 3 could no
          // longer jump the queue and the strict order assertion failed — correct product behaviour,
          // brittle test. The wider window is what makes "single-flight, focused next" deterministic.
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '1500',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      // Adopt all 4 tabs first (leaving lastViewedSessionId on ses_storm_0).
      for (const i of [1, 2, 3, 0]) {
        expect((await fetch(`${base}/api/session/ses_storm_${i}`)).status).toBe(200);
      }

      // Start tab 0 loading, then deterministically queue prefetches 1 then 2, then switch view to tab 3.
      const p0 = fetch(`${base}/api/session/ses_storm_0/message`);
      await waitForLog(logs, "asking the agent to load 'agent-storm-0'");
      const p1 = fetch(`${base}/api/session/ses_storm_1/message`);
      await waitForLog(logs, '[http] GET /api/session/ses_storm_1/message');
      const p2 = fetch(`${base}/api/session/ses_storm_2/message`);
      await waitForLog(logs, '[http] GET /api/session/ses_storm_2/message');
      expect((await fetch(`${base}/api/session/ses_storm_3`)).status).toBe(200);
      const p3a = fetch(`${base}/api/session/ses_storm_3/message`);
      const p3b = fetch(`${base}/api/session/ses_storm_3/message`);

      const responses = await Promise.all([p0, p1, p2, p3a, p3b]);
      for (const res of responses) {
        expect(res.status).toBe(200);
        const body = (await res.json()) as { data: unknown[] };
        expect(body.data.length).toBeGreaterThan(0);
      }

      const loadEvents = logs
        .map((line) => {
          const ask = /asking the agent to load '([^']+)'/.exec(line);
          if (ask) return `ask:${ask[1]}`;
          if (line.includes('history: load answered')) return 'done';
          return undefined;
        })
        .filter((entry): entry is string => entry !== undefined);

      // Strict single-flight alternation: ask -> done -> ask -> done...
      expect(loadEvents).toEqual([
        'ask:agent-storm-0',
        'done',
        'ask:agent-storm-3',
        'done',
        'ask:agent-storm-1',
        'done',
        'ask:agent-storm-2',
        'done',
      ]);
    });
  });

  it('does not let background prefetches steal focus or block cached tab switches via /terminal or ?limit=200', async () => {
    await withTempSessionMap('oac-storm-cached-switch-', 4, {}, async (dir) => {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '200',
        },
        focusGapMs: 120,
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      // Startup SessionTabsProvider syncs all tabs in a burst, leaving lastViewedSessionId on tab 0.
      for (const i of [1, 2, 3, 0]) {
        expect((await fetch(`${base}/api/session/ses_storm_${i}`)).status).toBe(200);
      }

      // Let tab 0 load (>120ms focusGapMs), which also warms the model catalog so /api/model
      // reads won't block on ensureCatalogSession below.
      expect((await fetch(`${base}/api/session/ses_storm_0/message?limit=20&order=desc`)).status).toBe(200);

      // Background prefetch for tab 1 starts (holds readLoad), then tab 2 queues behind it
      // (>120ms after startup burst) — must NOT steal focus.
      const p1 = fetch(`${base}/api/session/ses_storm_1/message?limit=20&order=desc`);
      await waitForLog(logs, "asking the agent to load 'agent-storm-1'");
      const p2 = fetch(`${base}/api/session/ses_storm_2/message?limit=20&order=desc`);
      await waitForLog(logs, '[http] GET /api/session/ses_storm_2/message');
      await Promise.all([
        fetch(`${base}/api/session/ses_storm_2/inbox`),
        fetch(`${base}/api/session/ses_storm_2/permission`),
        fetch(`${base}/api/session/ses_storm_2/form`),
      ]);
      expect((await fetch(`${base}/api/model`)).status).toBe(200);
      expect(logs.some((line) => line.includes('/api/model: focused=ses_storm_2'))).toBe(false);

      // User switches to cached tab 3 within focusGapMs of background prefetch: no GET /api/session/ses_storm_3,
      // only /terminal + /message?limit=20 + /message?limit=200.
      expect((await fetch(`${base}/api/experimental/session/ses_storm_3/terminal`)).status).toBe(200);
      expect((await fetch(`${base}/api/model`)).status).toBe(200);
      expect(logs.some((line) => line.includes('/api/model: focused=ses_storm_3'))).toBe(true);
      const p3a = fetch(`${base}/api/session/ses_storm_3/message?limit=20&order=desc`);
      const p3b = fetch(`${base}/api/session/ses_storm_3/message?limit=200&order=desc`);

      const responses = await Promise.all([p1, p2, p3a, p3b]);
      for (const res of responses) {
        expect(res.status).toBe(200);
        const body = (await res.json()) as { data: unknown[] };
        expect(body.data.length).toBeGreaterThan(0);
      }

      const asked = logs
        .map((line) => /asking the agent to load '([^']+)'/.exec(line)?.[1])
        .filter((entry): entry is string => entry !== undefined);
      expect(asked).toEqual([
        'agent-storm-0',
        'agent-storm-1',
        'agent-storm-3',
        'agent-storm-2',
      ]);
    });
  });

  it('promotes foreground session on ?limit=200, /experimental/job, and /rpc sessionID without GET /api/session/:id', async () => {
    await withTempSessionMap('oac-storm-fg-signals-', 4, {}, async (dir) => {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '200',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      for (const i of [1, 2, 3, 0]) {
        expect((await fetch(`${base}/api/session/ses_storm_${i}`)).status).toBe(200);
      }

      const p0 = fetch(`${base}/api/session/ses_storm_0/message?limit=20&order=desc`);
      await waitForLog(logs, "asking the agent to load 'agent-storm-0'");
      const p1 = fetch(`${base}/api/session/ses_storm_1/message?limit=20&order=desc`);
      await waitForLog(logs, '[http] GET /api/session/ses_storm_1/message');
      const p2 = fetch(`${base}/api/session/ses_storm_2/message?limit=20&order=desc`);
      await waitForLog(logs, '[http] GET /api/session/ses_storm_2/message');

      // Cached tab switch to tab 3 signaled via /experimental/job + /message?limit=200.
      expect(
        (await fetch(`${base}/api/experimental/job?sessionID=ses_storm_3&status=running&descendants=true`)).status,
      ).toBe(200);
      const p3 = fetch(`${base}/api/session/ses_storm_3/message?limit=200&order=desc`);

      await Promise.all([p0, p1, p2, p3]);

      const asked = logs
        .map((line) => /asking the agent to load '([^']+)'/.exec(line)?.[1])
        .filter((entry): entry is string => entry !== undefined);
      expect(asked).toEqual([
        'agent-storm-0',
        'agent-storm-3',
        'agent-storm-1',
        'agent-storm-2',
      ]);

      // Plugin RPC carrying input.sessionID also moves view/focus.
      const rpcRes = await fetch(`${base}/api/rpc/opencode.goal/get`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: { sessionID: 'ses_storm_2' } }),
      });
      expect(rpcRes.status).toBe(200);
      expect(server.viewedSessionId()).toBe('ses_storm_2');
    });
  });

  it('emits session.synthetic once for foreground unloaded tab switches and never for background prefetches or message JSON', async () => {
    await withTempSessionMap('oac-storm-synthetic-', 3, {}, async (dir) => {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '350',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      const stream = subscribe(base);
      await stream.ready;
      try {
        // Startup burst adopts [1, 0, 2] within FOCUS_GAP_MS, leaving `lastViewedSessionId` on
        // background tab 2 and `focus` on tab 1 while active tab 0 loads via ?limit=200.
        for (const i of [1, 0, 2]) {
          expect((await fetch(`${base}/api/session/ses_storm_${i}`)).status).toBe(200);
        }

        // Active tab 0 opens via ?limit=200 (>150ms grace delay) so it emits 1 loading notice.
        const r0 = await fetch(`${base}/api/session/ses_storm_0/message?limit=200&order=desc`);
        expect(r0.status).toBe(200);

        // Background prefetch for tab 1 starts holding readLoad; even though startup pinned `focus`
        // on ses_storm_1, a ?limit=20 prefetch must emit zero session.synthetic notices.
        const p1 = fetch(`${base}/api/session/ses_storm_1/message?limit=20&order=desc`);
        await waitForLog(logs, "asking the agent to load 'agent-storm-1'");

        // User switches to cached tab 2 while tab 1 is loading -> /terminal + both ?limit=20 and ?limit=200.
        expect((await fetch(`${base}/api/experimental/session/ses_storm_2/terminal`)).status).toBe(200);
        const p2a = fetch(`${base}/api/session/ses_storm_2/message?limit=20&order=desc`);
        const p2b = fetch(`${base}/api/session/ses_storm_2/message?limit=200&order=desc`);

        // Queued foreground load must emit session.synthetic immediately (before tab 1 finishes).
        const deadline = Date.now() + 250;
        while (Date.now() < deadline && syntheticEventsFor(stream.events, 'ses_storm_2').length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        const responses = await Promise.all([p1, p2a, p2b]);
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(syntheticEventsFor(stream.events, 'ses_storm_0')).toHaveLength(1);
        expect(syntheticEventsFor(stream.events, 'ses_storm_1')).toHaveLength(0);
        expect(syntheticEventsFor(stream.events, 'ses_storm_2')).toHaveLength(1);

        const notice = syntheticEventsFor(stream.events, 'ses_storm_2')[0]!;
        expect(notice.id).toMatch(/^evt_/);
        expect((notice.location as { directory?: string } | undefined)?.directory).toBe(dir);
        const payload = notice.data as { sessionID: string; text?: string; description?: string };
        expect(payload.sessionID).toBe('ses_storm_2');
        expect(payload.description?.trim().length).toBeGreaterThan(0);
        expect(payload.text).toBe(payload.description);

        for (const res of [r0, ...responses]) {
          expect(res.status).toBe(200);
          const body = (await res.json()) as { data: Array<{ type?: string; text?: string; description?: string }> };
          expect(body.data.length).toBeGreaterThan(0);
          expect(JSON.stringify(body.data)).not.toContain('Loading session history');
          expect(body.data.some((m) => m.type === 'synthetic')).toBe(false);
        }
      } finally {
        stream.close();
      }
    });
  });

  it('skips session.synthetic on fast unqueued loads and emits on late foreground promotion while already loading', async () => {
    // 1) Fast pooled load (<150ms grace window): zero flash even when ?limit=20 and ?limit=200 arrive together.
    await withTempSessionMap('oac-storm-fast-load-', 2, {}, async (dir) => {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
        },
        onLog: () => {},
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      // Warm pool with session 0 before subscribing so session 1 exercises a fast pooled session/load.
      expect((await fetch(`${base}/api/session/ses_storm_0`)).status).toBe(200);
      expect((await fetch(`${base}/api/session/ses_storm_0/message?limit=200&order=desc`)).status).toBe(200);

      const stream = subscribe(base);
      await stream.ready;
      try {
        expect((await fetch(`${base}/api/session/ses_storm_1`)).status).toBe(200);
        const [r20, r200] = await Promise.all([
          fetch(`${base}/api/session/ses_storm_1/message?limit=20&order=desc`),
          fetch(`${base}/api/session/ses_storm_1/message?limit=200&order=desc`),
        ]);
        expect(r20.status).toBe(200);
        expect(r200.status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 180));
        expect(stream.events.filter((e) => e.type === 'session.synthetic')).toHaveLength(0);
      } finally {
        stream.close();
      }
    });

    // 2) Late foreground promotion: background prefetch already holds readLoad when user switches to that tab.
    await withTempSessionMap('oac-storm-late-fg-', 2, {}, async (dir) => {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '500',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      for (const i of [1, 0]) {
        expect((await fetch(`${base}/api/session/ses_storm_${i}`)).status).toBe(200);
      }

      const stream = subscribe(base);
      await stream.ready;
      try {
        const bgPrefetch = fetch(`${base}/api/session/ses_storm_1/message?limit=20&order=desc`);
        await waitForLog(logs, "asking the agent to load 'agent-storm-1'");
        expect(stream.events.filter((e) => e.type === 'session.synthetic')).toHaveLength(0);

        // User switches to tab 1 while its background prefetch is still running session/load.
        expect((await fetch(`${base}/api/experimental/session/ses_storm_1/terminal`)).status).toBe(200);
        const fgMount = fetch(`${base}/api/session/ses_storm_1/message?limit=200&order=desc`);

        await Promise.all([bgPrefetch, fgMount]);
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(syntheticEventsFor(stream.events, 'ses_storm_1')).toHaveLength(1);
      } finally {
        stream.close();
      }
    });
  });

  it('emits session.synthetic when /terminal promotes an in-flight background prefetch without a second /message request', async () => {
    await withTempSessionMap('oac-storm-terminal-only-', 2, {}, async (dir) => {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '500',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      for (const i of [0, 1]) {
        expect((await fetch(`${base}/api/session/ses_storm_${i}`)).status).toBe(200);
      }

      const stream = subscribe(base);
      await stream.ready;
      try {
        // Even though ses_storm_1 was last in the GET /api/session/:id startup burst,
        // its ?limit=20 background prefetch must emit zero notices before foreground promotion.
        const bgPrefetch = fetch(`${base}/api/session/ses_storm_1/message?limit=20&order=desc`);
        await waitForLog(logs, "asking the agent to load 'agent-storm-1'");
        expect(stream.events.filter((e) => e.type === 'session.synthetic')).toHaveLength(0);

        // Real opencode TUI switches to tab 1 via /terminal + /job without re-requesting /message.
        expect((await fetch(`${base}/api/experimental/session/ses_storm_1/terminal`)).status).toBe(200);
        expect(
          (
            await fetch(`${base}/api/experimental/job?sessionID=ses_storm_1&status=running&descendants=true`)
          ).status,
        ).toBe(200);

        await bgPrefetch;
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(syntheticEventsFor(stream.events, 'ses_storm_1')).toHaveLength(1);
      } finally {
        stream.close();
      }
    });
  });
});
