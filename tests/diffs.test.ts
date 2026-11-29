import { describe, expect, it } from 'vitest';
import { synthesizeMetadataFiles, unifiedDiff } from '../src/translate/diffs.js';
import type { SessionUpdate } from '../src/acp/types.js';

const update = (extra: Record<string, unknown> = {}): SessionUpdate =>
  ({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', ...extra }) as SessionUpdate;

describe('unifiedDiff', () => {
  it('builds a valid unified diff with context and accurate counts for an edit', () => {
    const oldText = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n');
    const newText = ['line 1', 'line 2', 'line THREE', 'line 4', 'line 5'].join('\n');

    const result = unifiedDiff('src/foo.ts', oldText, newText);
    expect(result).toBeDefined();
    expect(result!.additions).toBe(1);
    expect(result!.deletions).toBe(1);
    expect(result!.patch).toBe(
      [
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -1,5 +1,5 @@',
        ' line 1',
        ' line 2',
        '-line 3',
        '+line THREE',
        ' line 4',
        ' line 5',
      ].join('\n'),
    );
  });

  it('splits distant changes into separate hunks with 3 lines of context', () => {
    const oldLines = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`);
    const newLines = [...oldLines];
    newLines[1] = 'row 2 edited';
    newLines[18] = 'row 19 edited';

    const result = unifiedDiff('a.txt', oldLines.join('\n'), newLines.join('\n'));
    expect(result).toBeDefined();
    expect(result!.additions).toBe(2);
    expect(result!.deletions).toBe(2);
    const hunks = result!.patch.match(/^@@ -\d+,\d+ \+\d+,\d+ @@$/gm);
    expect(hunks).toHaveLength(2);
    expect(hunks![0]).toBe('@@ -1,5 +1,5 @@');
    expect(hunks![1]).toBe('@@ -16,5 +16,5 @@');
  });

  it('formats a newly added file when oldText is null or omitted', () => {
    const result = unifiedDiff('new.ts', null, 'export const x = 1;\nexport const y = 2;\n');
    expect(result).toEqual({
      additions: 2,
      deletions: 0,
      patch: [
        '--- /dev/null',
        '+++ b/new.ts',
        '@@ -0,0 +1,2 @@',
        '+export const x = 1;',
        '+export const y = 2;',
      ].join('\n'),
    });
  });

  it('returns undefined when oldText and newText are identical', () => {
    expect(unifiedDiff('a.ts', 'same\n', 'same\n')).toBeUndefined();
  });
});

describe('synthesizeMetadataFiles', () => {
  it('synthesizes metadata.files from ACP diff content blocks and computes relativePath', () => {
    const files = synthesizeMetadataFiles({
      update: update({
        content: [
          {
            type: 'diff',
            path: '/repo/proj/src/index.ts',
            oldText: 'const a = 1;\n',
            newText: 'const a = 2;\n',
          },
        ],
      }),
      toolName: 'edit',
      directory: '/repo/proj',
    });

    expect(files).toHaveLength(1);
    expect(files![0]).toMatchObject({
      type: 'update',
      relativePath: 'src/index.ts',
      filePath: '/repo/proj/src/index.ts',
      additions: 1,
      deletions: 1,
    });
    expect(files![0]!.patch).toContain('--- a/src/index.ts');
    expect(files![0]!.patch).toContain('-const a = 1;');
    expect(files![0]!.patch).toContain('+const a = 2;');
  });

  it('marks ACP diff blocks with null or omitted oldText as add, and delete kind as delete', () => {
    const omittedRaw = JSON.parse('{"sessionUpdate":"tool_call_update","toolCallId":"c1","content":[{"type":"diff","path":"/repo/proj/created.ts","newText":"hi\\n"}]}') as SessionUpdate;
    const added = synthesizeMetadataFiles({
      update: omittedRaw,
      toolName: 'edit',
      directory: '/repo/proj',
    });
    expect(added).toHaveLength(1);
    expect(added![0]).toMatchObject({
      type: 'add',
      relativePath: 'created.ts',
      filePath: '/repo/proj/created.ts',
      additions: 1,
      deletions: 0,
    });

    const deleted = synthesizeMetadataFiles({
      update: update({
        kind: 'delete',
        content: [{ type: 'diff', path: '/repo/proj/old.ts', oldText: 'bye\n', newText: '' }],
      }),
      toolName: 'patch',
      directory: '/repo/proj',
    });
    expect(deleted).toHaveLength(1);
    expect(deleted![0]).toMatchObject({
      type: 'delete',
      relativePath: 'old.ts',
      filePath: '/repo/proj/old.ts',
      additions: 0,
      deletions: 1,
    });
  });

  it('synthesizes metadata.files from PascalCase and snake_case edit rawInput pairs', () => {
    const pascal = synthesizeMetadataFiles({
      update: update(),
      toolName: 'edit',
      input: { Path: '/repo/proj/src/app.ts', Target: 'oldVal', Replacement: 'newVal' },
      directory: '/repo/proj',
    });
    expect(pascal).toHaveLength(1);
    expect(pascal![0]).toMatchObject({
      type: 'update',
      relativePath: 'src/app.ts',
      filePath: '/repo/proj/src/app.ts',
      additions: 1,
      deletions: 1,
    });
    expect(pascal![0]!.patch).toContain('-oldVal');
    expect(pascal![0]!.patch).toContain('+newVal');

    const snake = synthesizeMetadataFiles({
      update: update(),
      toolName: 'edit',
      input: { file_path: 'lib/util.ts', old_string: 'a\nb', new_string: 'a\nc' },
    });
    expect(snake).toHaveLength(1);
    expect(snake![0]).toMatchObject({
      type: 'update',
      relativePath: 'lib/util.ts',
      filePath: 'lib/util.ts',
      additions: 1,
      deletions: 1,
    });
  });

  it('does not synthesize metadata.files for write tools', () => {
    const files = synthesizeMetadataFiles({
      update: update(),
      toolName: 'write',
      input: { Path: '/repo/proj/src/app.ts', Content: 'hello' },
      directory: '/repo/proj',
    });
    expect(files).toBeUndefined();
  });

  it('yields undefined when rawOutput.metadata.files already has entries', () => {
    const files = synthesizeMetadataFiles({
      update: update({
        rawOutput: {
          metadata: {
            files: [{ type: 'update', relativePath: 'x.ts', filePath: '/x.ts', patch: '...', additions: 1, deletions: 0 }],
          },
        },
        content: [{ type: 'diff', path: '/y.ts', oldText: 'a', newText: 'b' }],
      }),
      toolName: 'edit',
    });
    expect(files).toBeUndefined();
  });
});
