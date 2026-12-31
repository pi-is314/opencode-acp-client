import { describe, expect, it } from 'vitest';

import { COMPLETION_SHELLS, completionScript, isCompletionShell } from '../src/completions.js';

describe('static shell completion', () => {
  it('supports the same six shell names as opencode', () => {
    expect([...COMPLETION_SHELLS]).toEqual(['bash', 'zsh', 'fish', 'powershell', 'sh', 'pwsh']);
    for (const shell of COMPLETION_SHELLS) expect(isCompletionShell(shell)).toBe(true);
    expect(isCompletionShell('tcsh')).toBe(false);
  });

  it('registers both command names and knows our service surface', () => {
    const bash = completionScript('bash');
    expect(bash).toContain('complete -F _oc_acp_client oc-acp-client opencode-acp-client');
    expect(bash).toContain('start restart stop status get set unset');
    expect(bash).toContain('disabled hostname port ports password cors env remote');
    expect(bash).toContain('bash zsh fish powershell sh pwsh');
    expect(bash).toContain('session');
    expect(bash).toContain('sync');
    expect(bash).toContain('--dry-run');
    expect(bash).toContain('--opencode-bin');
  });

  it('emits a valid-shaped script for every shell family', () => {
    expect(completionScript('zsh')).toMatch(/^#compdef oc-acp-client opencode-acp-client/m);
    expect(completionScript('zsh')).toContain('_oc_acp_client');
    expect(completionScript('fish')).toContain('complete -c $cmd');
    expect(completionScript('fish')).toContain('__fish_seen_subcommand_from service');
    expect(completionScript('powershell')).toContain('Register-ArgumentCompleter -Native');
    expect(completionScript('powershell')).toContain("'oc-acp-client','opencode-acp-client'");
    expect(completionScript('sh')).toBe(completionScript('bash'));
    expect(completionScript('pwsh')).toBe(completionScript('powershell'));
  });
});
