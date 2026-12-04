import { describe, expect, it } from 'vitest';
import type { RequestPermissionRequest } from '../src/acp/types.js';
import { buildPermissionRequestInfo } from '../src/translate/permissions.js';

const DIR = '/repo';

function makeRequest(
  toolCall: RequestPermissionRequest['toolCall'],
  options: RequestPermissionRequest['options'] = [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ],
): RequestPermissionRequest {
  return {
    sessionId: 'acp_ses_1',
    toolCall,
    options,
  };
}

describe('buildPermissionRequestInfo', () => {
  it('synthesizes metadata.files and edit action from ACP diff content blocks', () => {
    const info = buildPermissionRequestInfo({
      requestId: 'perm_1',
      sessionId: 'ses_1',
      directory: DIR,
      request: makeRequest({
        toolCallId: 'call-diff',
        title: 'Edit index.ts',
        kind: 'edit',
        content: [
          {
            type: 'diff',
            path: '/repo/src/index.ts',
            oldText: 'const a = 1;\n',
            newText: 'const a = 2;\n',
          },
        ],
      }),
    });

    expect(info.action).toBe('edit');
    expect(info.resources).toEqual(['/repo/src/index.ts']);
    expect(info.message).toBe('Edit index.ts');
    const files = info.metadata?.['files'] as Array<Record<string, unknown>>;
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      type: 'update',
      filePath: '/repo/src/index.ts',
      relativePath: 'src/index.ts',
      additions: 1,
      deletions: 1,
    });
    expect(String(files[0]!['patch'])).toContain('-const a = 1;');
    expect(String(files[0]!['patch'])).toContain('+const a = 2;');
  });

  it('synthesizes metadata.files from rawInput old/new edit pairs', () => {
    const info = buildPermissionRequestInfo({
      requestId: 'perm_2',
      sessionId: 'ses_1',
      directory: DIR,
      request: makeRequest({
        toolCallId: 'call-pair',
        name: 'edit_file',
        kind: 'edit',
        rawInput: {
          Path: '/repo/app.ts',
          Target: 'oldLine\n',
          Replacement: 'newLine\n',
        },
      }),
    });

    expect(info.action).toBe('edit');
    expect(info.resources).toEqual(['/repo/app.ts']);
    const files = info.metadata?.['files'] as Array<Record<string, unknown>>;
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      type: 'update',
      filePath: '/repo/app.ts',
      relativePath: 'app.ts',
      additions: 1,
      deletions: 1,
    });
  });

  it('maps write { Path, Content } onto edit with an add PatchFileEntry', () => {
    const info = buildPermissionRequestInfo({
      requestId: 'perm_write',
      sessionId: 'ses_1',
      directory: DIR,
      request: makeRequest({
        toolCallId: 'call-write',
        name: 'write_file',
        title: 'Write hello.ts',
        kind: 'edit',
        rawInput: {
          Path: '/repo/hello.ts',
          Content: 'export const hello = true;\n',
        },
      }),
    });

    expect(info.action).toBe('edit');
    expect(info.resources).toEqual(['/repo/hello.ts']);
    const files = info.metadata?.['files'] as Array<Record<string, unknown>>;
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      type: 'add',
      filePath: '/repo/hello.ts',
      relativePath: 'hello.ts',
      additions: 1,
      deletions: 0,
    });
    expect(String(files[0]!['patch'])).toContain('--- /dev/null');
    expect(String(files[0]!['patch'])).toContain('+export const hello = true;');
  });

  it('maps multi-file apply_patch onto edit with both PatchFileEntry entries', () => {
    const info = buildPermissionRequestInfo({
      requestId: 'perm_patch',
      sessionId: 'ses_1',
      directory: DIR,
      request: makeRequest({
        toolCallId: 'call-patch',
        name: 'apply_patch',
        title: 'Patch two files',
        kind: 'edit',
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'a=1\n', newText: 'a=2\n' },
          { type: 'diff', path: '/repo/b.ts', oldText: 'b=1\n', newText: 'b=2\n' },
        ],
      }),
    });

    expect(info.action).toBe('edit');
    expect(info.resources).toEqual(['/repo/a.ts', '/repo/b.ts']);
    const files = info.metadata?.['files'] as Array<Record<string, unknown>>;
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ relativePath: 'a.ts' });
    expect(files[1]).toMatchObject({ relativePath: 'b.ts' });
  });

  it('extracts shell command from CommandLine / command', () => {
    const fromCommandLine = buildPermissionRequestInfo({
      requestId: 'perm_sh_1',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'call-sh-1',
        name: 'run_command',
        title: 'List files',
        kind: 'execute',
        rawInput: { CommandLine: 'ls -la /tmp' },
      }),
    });
    expect(fromCommandLine.action).toBe('shell');
    expect(fromCommandLine.resources).toEqual(['ls -la /tmp']);

    const fromBash = buildPermissionRequestInfo({
      requestId: 'perm_sh_2',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'call-sh-2',
        name: 'bash',
        rawInput: { command: 'git status' },
      }),
    });
    expect(fromBash.action).toBe('shell');
    expect(fromBash.resources).toEqual(['git status']);
  });

  it('extracts action and resources for read, glob, grep, webfetch, and websearch', () => {
    const read = buildPermissionRequestInfo({
      requestId: 'perm_read',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'c-read',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: '/repo/README.md' },
      }),
    });
    expect(read.action).toBe('read');
    expect(read.resources).toEqual(['/repo/README.md']);

    const glob = buildPermissionRequestInfo({
      requestId: 'perm_glob',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'c-glob',
        name: 'find_files',
        kind: 'search',
        rawInput: { Pattern: 'src/**/*.ts' },
      }),
    });
    expect(glob.action).toBe('glob');
    expect(glob.resources).toEqual(['src/**/*.ts']);

    const grep = buildPermissionRequestInfo({
      requestId: 'perm_grep',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'c-grep',
        name: 'grep',
        kind: 'search',
        rawInput: { regex: 'buildPermissionRequestInfo' },
      }),
    });
    expect(grep.action).toBe('grep');
    expect(grep.resources).toEqual(['buildPermissionRequestInfo']);

    const webfetch = buildPermissionRequestInfo({
      requestId: 'perm_fetch',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'c-fetch',
        kind: 'fetch',
        rawInput: { uri: 'https://example.com/docs' },
      }),
    });
    expect(webfetch.action).toBe('webfetch');
    expect(webfetch.resources).toEqual(['https://example.com/docs']);
    expect(webfetch.metadata?.['url']).toBe('https://example.com/docs');

    const websearch = buildPermissionRequestInfo({
      requestId: 'perm_search',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'c-search',
        name: 'web_search',
        kind: 'fetch',
        rawInput: { search_query: 'opencode permission request' },
      }),
    });
    expect(websearch.action).toBe('websearch');
    expect(websearch.resources).toEqual(['opencode permission request']);
    expect(websearch.metadata?.['query']).toBe('opencode permission request');
  });

  it('sets save to ["*"] only when allow_always is offered', () => {
    const withAlways = buildPermissionRequestInfo({
      requestId: 'perm_always',
      sessionId: 'ses_1',
      request: makeRequest(
        { toolCallId: 'c1', name: 'bash', rawInput: { command: 'echo ok' } },
        [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      ),
    });
    expect(withAlways.save).toEqual(['*']);

    const withoutAlways = buildPermissionRequestInfo({
      requestId: 'perm_once',
      sessionId: 'ses_1',
      request: makeRequest({ toolCallId: 'c2', name: 'bash', rawInput: { command: 'echo ok' } }),
    });
    expect(withoutAlways.save).toBeUndefined();
    expect('save' in withoutAlways).toBe(false);
  });

  it('links source to the active tool part and falls back cleanly when no part exists', () => {
    const linked = buildPermissionRequestInfo({
      requestId: 'perm_linked',
      sessionId: 'ses_1',
      directory: DIR,
      request: makeRequest({ toolCallId: 'call-1' }),
      activeTool: {
        partId: 'prt_1',
        messageId: 'msg_1',
        toolName: 'edit',
        rawInput: { Path: '/repo/file.ts', Target: 'a\n', Replacement: 'b\n' },
        metadata: {
          files: [
            {
              type: 'update',
              filePath: '/repo/file.ts',
              relativePath: 'file.ts',
              patch: '--- a/file.ts\n+++ b/file.ts\n@@ -1,1 +1,1 @@\n-a\n+b',
              additions: 1,
              deletions: 1,
            },
          ],
        },
      },
    });
    expect(linked.action).toBe('edit');
    expect(linked.source).toEqual({ type: 'tool', id: 'prt_1', messageID: 'msg_1' });
    expect(linked.resources).toEqual(['/repo/file.ts']);
    expect(Array.isArray(linked.metadata?.['files'])).toBe(true);

    const deferred = buildPermissionRequestInfo({
      requestId: 'perm_deferred',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'call-2',
        kind: 'execute',
        rawInput: { command: 'pwd' },
      }),
      activeTool: {
        messageId: 'msg_1',
        rawInput: { cwd: '/repo' },
      },
    });
    expect(deferred.action).toBe('shell');
    expect(deferred.resources).toEqual(['pwd']);
    expect(deferred.source).toBeUndefined();
    expect('source' in deferred).toBe(false);
  });

  it('preserves unknown tool names and extracts location paths on fallback', () => {
    const risky = buildPermissionRequestInfo({
      requestId: 'perm_risky',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'call-risky',
        title: 'risky',
        kind: 'other',
        rawInput: { danger: true },
      }),
    });
    expect(risky.action).toBe('risky');
    expect(risky.resources).toEqual([]);
    expect(risky.message).toBe('risky');
    expect(risky.metadata).toEqual({});

    const otherWithLocation = buildPermissionRequestInfo({
      requestId: 'perm_other',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'call-other',
        kind: 'other',
        locations: [{ path: '/repo/secret.key' }],
      }),
    });
    expect(otherWithLocation.action).toBe('other');
    expect(otherWithLocation.resources).toEqual(['/repo/secret.key']);
    expect(otherWithLocation.message).toBeUndefined();
  });

  it('preserves locked activeTool.toolName and higher-priority fileSource over later request_permission fields', () => {
    const subagent = buildPermissionRequestInfo({
      requestId: 'perm_locked',
      sessionId: 'ses_1',
      request: makeRequest({
        toolCallId: 'call-sub',
        name: 'exec_command',
        title: 'Start subagent explorer',
        kind: 'other',
      }),
      activeTool: {
        partId: 'prt_sub',
        messageId: 'msg_sub',
        toolName: 'task',
      },
    });
    expect(subagent.action).toBe('subagent');
    expect(subagent.source).toEqual({ type: 'tool', id: 'prt_sub', messageID: 'msg_sub' });

    const preservedDiff = buildPermissionRequestInfo({
      requestId: 'perm_prio',
      sessionId: 'ses_1',
      directory: DIR,
      request: makeRequest({
        toolCallId: 'call-diff',
        kind: 'edit',
        rawInput: { Path: '/repo/file.ts', Target: 'wrong', Replacement: 'pair' },
      }),
      activeTool: {
        partId: 'prt_diff',
        messageId: 'msg_diff',
        toolName: 'edit',
        fileSource: 2,
        metadata: {
          files: [
            {
              type: 'update',
              filePath: '/repo/file.ts',
              relativePath: 'file.ts',
              patch: '--- a/file.ts\n+++ b/file.ts\n@@ -1,1 +1,1 @@\n-from-diff\n+to-diff',
              additions: 1,
              deletions: 1,
            },
          ],
        },
      },
    });
    const files = preservedDiff.metadata?.['files'] as Array<Record<string, unknown>>;
    expect(files).toHaveLength(1);
    expect(String(files[0]!['patch'])).toContain('-from-diff');
  });
});
