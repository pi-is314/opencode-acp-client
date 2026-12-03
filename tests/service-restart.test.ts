import { describe, expect, it } from 'vitest';
import { agentsToRestore } from '../src/index.js';

const live = () => true;
const dead = () => false;

describe('what a service restart brings back', () => {
  // ★ The defect this pins, measured with several TUIs open: `service restart` started an empty
  // service, nothing asked it for the agents that had been running, and every open TUI sat in
  // "reconnecting" forever (it retries its old bridge URL and cannot be told a new one — the TUI is
  // another process, so opencode's in-process `reconnect` callback is not available to us).
  it('restores every agent whose bridge was alive, with the command and directory it had', () => {
    expect(
      agentsToRestore(
        [
          { agent: 'dsh fish', command: 'dsh', args: ['fish'], directory: '/w/metabase', pid: 11 },
          { agent: 'qwen --acp', command: 'qwen', args: ['--acp'], directory: '/w/charon', pid: 12 },
        ],
        live,
      ),
    ).toEqual([
      { agent: 'dsh fish', command: 'dsh', args: ['fish'], directory: '/w/metabase' },
      { agent: 'qwen --acp', command: 'qwen', args: ['--acp'], directory: '/w/charon' },
    ]);
  });

  it('skips a record whose bridge is gone, and one with no command to start', () => {
    expect(
      agentsToRestore(
        [
          { agent: 'dead one', command: 'dsh', args: [], directory: '/w', pid: 99 },
          { agent: 'no command', directory: '/w', pid: 5 },
          { agent: 'alive one', command: 'dsh', args: [], directory: '/w', pid: 7 },
        ],
        (pid) => pid === 7,
      ),
    ).toEqual([{ agent: 'alive one', command: 'dsh', args: [], directory: '/w' }]);
  });

  it('restores an agent once, not once per directory it served', () => {
    // One bridge serves several workspaces (the daemon is keyed on the agent, not the directory).
    const rows = agentsToRestore(
      [
        { agent: 'dsh fish', command: 'dsh', args: ['fish'], directory: '/w/a', pid: 1 },
        { agent: 'dsh fish', command: 'dsh', args: ['fish'], directory: '/w/b', pid: 1 },
      ],
      live,
    );
    expect(rows).toHaveLength(1);
  });

  it('treats an explicit `alive: false` as gone', () => {
    expect(
      agentsToRestore([{ agent: 'x', command: 'dsh', args: [], directory: '/w', alive: false }], live),
    ).toEqual([]);
  });
});
