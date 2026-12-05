import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const servers: BridgeServer[] = [];
const tempDirs: string[] = [];
const logs: string[] = [];
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let testHome = '';
let testWorkspace = '';

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, id: string, body = 'do the thing.', name = id): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test skill ${id}\n---\n${body}\n`,
    'utf8',
  );
  return dir;
}

async function startBridge(extra: Record<string, string> = {}): Promise<string> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: testWorkspace,
    port: 0,
    env: { FAKE_ACP_SCENARIO: 'rich-turn', FAKE_ACP_MODELS: '1', ...extra },
    onLog: (line) => logs.push(line),
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

async function createSession(url: string): Promise<string> {
  const res = await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  return ((await res.json()) as { data: { id: string } }).data.id;
}

async function runTurn(
  url: string,
  session: string,
  body: Record<string, unknown>,
  endpoint: 'prompt' | 'command' = 'prompt',
): Promise<void> {
  const res = await fetch(`${url}/api/session/${session}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(endpoint === 'command' ? 204 : 200);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const active = (await (await fetch(`${url}/api/session/active`)).json()) as {
      data: Record<string, unknown>;
    };
    if (!(session in (active.data ?? {}))) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('turn did not complete');
}

async function lastEcho(url: string, session: string): Promise<string> {
  const res = await fetch(`${url}/api/session/${session}/message`);
  const body = (await res.json()) as { data: Array<{ type: string; content?: unknown }> };
  const reply = [...body.data]
    .reverse()
    .find((m) => m.type === 'assistant' && JSON.stringify(m.content ?? []).includes('ECHO'));
  return JSON.stringify(reply?.content ?? []);
}

beforeEach(() => {
  savedHome = process.env['HOME'];
  savedUserProfile = process.env['USERPROFILE'];
  testHome = makeTempDir('oac-skill-home-');
  testWorkspace = makeTempDir('oac-skill-ws-');
  process.env['HOME'] = testHome;
  process.env['USERPROFILE'] = testHome;
});

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  logs.length = 0;
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  if (savedUserProfile === undefined) delete process.env['USERPROFILE'];
  else process.env['USERPROFILE'] = savedUserProfile;
  for (const dir of tempDirs.splice(0)) {
    removeDirSync(dir);
  }
});

describe('cross-agent skill discovery (Ticket 11)', () => {
  it('discovers skills from .agents/skills and .claude/skills in workspace and HOME', async () => {
    writeSkill(join(testWorkspace, '.agents', 'skills'), 'ws-agent-skill');
    writeSkill(join(testWorkspace, '.claude', 'skills'), 'ws-claude-skill');
    writeSkill(join(testHome, '.agents', 'skills'), 'home-agent-skill');
    writeSkill(join(testHome, '.claude', 'skills'), 'home-claude-skill');

    const url = await startBridge();
    const res = await fetch(`${url}/api/skill?location[directory]=${encodeURIComponent(testWorkspace)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; name: string; path: string }> };
    const ids = body.data.map((s) => s.id);
    expect(ids).toEqual(
      expect.arrayContaining(['ws-agent-skill', 'ws-claude-skill', 'home-agent-skill', 'home-claude-skill']),
    );
  });

  it('follows symlinked roots and skill directories while ignoring broken symlinks', async () => {
    const sharedSkills = join(testWorkspace, 'shared-skills');
    writeSkill(sharedSkills, 'root-linked-skill');
    mkdirSync(join(testWorkspace, '.agents'), { recursive: true });
    symlinkSync(sharedSkills, join(testWorkspace, '.agents', 'skills'), 'junction');

    const externalTarget = writeSkill(makeTempDir('oac-skill-ext-'), 'external-target');
    const homeAgentsSkills = join(testHome, '.agents', 'skills');
    mkdirSync(homeAgentsSkills, { recursive: true });
    symlinkSync(externalTarget, join(homeAgentsSkills, 'entry-linked-skill'), 'junction');
    symlinkSync(join(testHome, 'does-not-exist'), join(homeAgentsSkills, 'broken-skill'), 'junction');

    const url = await startBridge();
    const res = await fetch(`${url}/api/skill?location[directory]=${encodeURIComponent(testWorkspace)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    const ids = body.data.map((s) => s.id);
    expect(ids).toContain('root-linked-skill');
    expect(ids).toContain('entry-linked-skill');
    expect(ids).not.toContain('broken-skill');
  });

  it('deduplicates overlapping symlinked roots and prefers workspace over home for duplicate ids', async () => {
    const wsOpenCode = join(testWorkspace, '.opencode', 'skills');
    writeSkill(wsOpenCode, 'shared-id', 'workspace copy', 'ws-name');
    mkdirSync(join(testWorkspace, '.agents'), { recursive: true });
    symlinkSync(wsOpenCode, join(testWorkspace, '.agents', 'skills'), 'junction');

    const homeAgents = join(testHome, '.agents', 'skills');
    writeSkill(homeAgents, 'shared-id', 'home copy', 'home-name');

    const url = await startBridge();
    const res = await fetch(`${url}/api/skill?location[directory]=${encodeURIComponent(testWorkspace)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; name: string; content: string }> };
    const matches = body.data.filter((s) => s.id === 'shared-id');
    expect(matches).toHaveLength(1);
    expect(matches[0]!.name).toBe('ws-name');
    expect(matches[0]!.content).toContain('workspace copy');
  });

  it('inlines skill_content in prompt for .agents/skills, .claude/skills, and symlinked skills', async () => {
    const agentSkillDir = writeSkill(join(testWorkspace, '.agents', 'skills'), 'ws-agent', 'follow agent rules');
    writeFileSync(join(agentSkillDir, 'helper.txt'), 'helper', 'utf8');

    const linkedTarget = writeSkill(makeTempDir('oac-skill-link-'), 'real-linked', 'follow linked rules');
    const homeClaude = join(testHome, '.claude', 'skills');
    mkdirSync(homeClaude, { recursive: true });
    const linkPath = join(homeClaude, 'linked-claude');
    symlinkSync(linkedTarget, linkPath, 'junction');

    const url = await startBridge({ FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    await runTurn(url, session, {
      text: 'apply both',
      skills: [
        { id: 'ws-agent', name: 'ws-agent' },
        { id: 'linked-claude', name: 'linked-claude' },
        { id: '../escape', name: 'bad' },
      ],
    });

    expect(logs.some((line) => line.includes('prompt mentions: skills forwarded 2'))).toBe(true);
    expect(logs.some((line) => line.includes('unknown skill: ../escape'))).toBe(true);
    const echo = await lastEcho(url, session);
    expect(echo).toContain('# Skill: ws-agent');
    expect(echo).toContain('follow agent rules');
    expect(echo).toContain('helper.txt');
    expect(echo).toContain('# Skill: linked-claude');
    expect(echo).toContain('follow linked rules');
  });

  it('keeps GET /api/skill and prompt skillBlock aligned on cross-ID symlinks', async () => {
    const homeSkills = join(testHome, '.agents', 'skills');
    const realDir = writeSkill(homeSkills, 'real-b', 'canonical body');
    const wsAgents = join(testWorkspace, '.agents', 'skills');
    mkdirSync(wsAgents, { recursive: true });
    symlinkSync(realDir, join(wsAgents, 'alias-a'), 'junction');

    const url = await startBridge({ FAKE_ACP_ECHO_PROMPT: '1' });
    const listRes = await fetch(`${url}/api/skill?location[directory]=${encodeURIComponent(testWorkspace)}`);
    const listedIds = ((await listRes.json()) as { data: Array<{ id: string }> }).data.map((s) => s.id);
    expect(listedIds).toEqual(['alias-a']);

    const session = await createSession(url);
    await runTurn(url, session, {
      text: 'try both ids',
      skills: [
        { id: 'alias-a', name: 'alias-a' },
        { id: 'real-b', name: 'real-b' },
      ],
    });
    expect(logs.some((line) => line.includes('prompt mentions: skills forwarded 1'))).toBe(true);
    expect(logs.some((line) => line.includes('unknown skill: real-b'))).toBe(true);
  });

  it('forwards attached skills ahead of slash command text on POST /command', async () => {
    writeSkill(join(testWorkspace, '.agents', 'skills'), 'tdd', 'write failing test first');

    const url = await startBridge({ FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    await runTurn(
      url,
      session,
      {
        name: 'implement',
        text: '@tdd ticket 11',
        skills: [{ id: 'tdd', name: 'tdd' }],
      },
      'command',
    );

    const echo = await lastEcho(url, session);
    const skillPos = echo.indexOf('<skill_content name=\\"tdd\\">');
    const cmdPos = echo.indexOf('/implement @tdd ticket 11');
    expect(skillPos).toBeGreaterThan(-1);
    expect(cmdPos).toBeGreaterThan(skillPos);
    // Untestable with fake-acp-agent.mjs (requires a real ACP agent):
    // 1. Whether a real agent's slash-command prefix parser still triggers `/<cmd>` when
    //    `<skill_content>` occupies blocks[0] ahead of `/<cmd>` in blocks[1].
    // 2. How a real agent resolves or deduplicates `/<skill> ... @<same_skill>` when both
    //    expand the same skill (or when workspace vs HOME copies differ on the agent side).
  });
});
