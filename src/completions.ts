/**
 * Static shell completion for this CLI.
 *
 * The `--completions <shell>` surface mirrors opencode's: the same six names, a static script, and
 * no second invocation of the CLI while Tab is pressed. The command inventory is ours, though:
 * our top level refuses opencode's `models`/`auth`/`mcp`/`session delete`, and adds the
 * `-- <agent>` convention, so borrowing opencode's generated command data would advertise commands
 * this binary rejects. The shell wrappers are deliberately small and local.
 */

export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish', 'powershell', 'sh', 'pwsh'] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

const PROGRAMS = ['oc-acp-client', 'opencode-acp-client'] as const;
const TOP_COMMANDS = [
  ['session', 'History: conversations this tool remembers'],
  ['serve', 'Be the bridge in the foreground (no TUI)'],
  ['service', 'Manage the background service'],
  ['pair', 'Print links for the running agents'],
  ['upgrade', 'Move this package to a newer version'],
  ['update', 'Alias of upgrade'],
] as const;
const SERVICE_ACTIONS = [
  ['start', 'Start the background service'],
  ['restart', 'Restart the background service'],
  ['stop', 'Stop the background service'],
  ['status', 'Show the service URL and its agents'],
  ['get', 'Read one service setting'],
  ['set', 'Write one service setting'],
  ['unset', 'Remove one service setting'],
] as const;
const SERVICE_KEYS = [
  ['disabled', 'Do not auto-start the service'],
  ['hostname', 'Bind address for every agent bridge'],
  ['port', 'Pin the first agent bridge'],
  ['ports', 'Pin ports by agent identity'],
  ['password', 'Password for the bridge'],
  ['cors', 'Extra allowed origin'],
  ['env', 'Environment variable for the service'],
  ['remote', 'Enable or disable remote access'],
] as const;
const TOP_FLAGS = [
  '--help',
  '-h',
  '--version',
  '-v',
  '--continue',
  '-c',
  '--session',
  '-s',
  '--server',
  '--standalone',
  '--auto',
  '--prompt',
  '--completions',
  '--log-level',
  '--print-logs',
  '--no-service',
  '--opencode-bin',
  '--web-password',
  '--hostname',
  '--port',
  '--cors',
];
const SHELL_CHOICES = ['bash', 'zsh', 'fish', 'powershell', 'sh', 'pwsh'];
const LOG_LEVELS = ['all', 'trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal', 'none'];
const SESSION_LIST_FLAGS = ['--json', '--all', '--limit', '--offset', '--directory', '--width', '--help'];
const SESSION_SYNC_FLAGS = ['--dry-run', '--match', '--exclude', '--limit', '--directory', '--json', '--help'];
const SERVE_FLAGS = ['--port', '--hostname', '--cors', '--service', '--web-password', '--opencode-bin', '--help'];
const PAIR_FLAGS = ['--remote', '--url', '--yes', '-y', '--help'];
const UPGRADE_FLAGS = ['--check', '--help'];
const SERVICE_FLAGS = ['--opencode-bin', '--help'];

function words(values: readonly string[]): string {
  return values.join(' ');
}

function bashScript(): string {
  return `###-begin-oc-acp-client-completions-###
#
# Static completion script for Bash
#
# Installation:
#   oc-acp-client --completions bash >> ~/.bashrc
#
_oc_acp_client() {
  local cur prev first second third i
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  first="\${COMP_WORDS[1]:-}"
  second="\${COMP_WORDS[2]:-}"
  third="\${COMP_WORDS[3]:-}"

  for ((i = 1; i < COMP_CWORD; i++)); do
    [ "\${COMP_WORDS[i]}" = "--" ] && return 0
  done

  _oac_offer() { COMPREPLY=( $(compgen -W "$1" -- "$cur") ); }

  case "$prev" in
    --completions) _oac_offer "${words(SHELL_CHOICES)}"; return 0 ;;
    --log-level) _oac_offer "${words(LOG_LEVELS)}"; return 0 ;;
    --session|-s|--prompt|--server|--web-password|--opencode-bin|--port|--hostname|--limit|--offset|--directory|--width|--match|--exclude|--url) return 0 ;;
  esac

  if [ "$first" = "service" ]; then
    if [[ "$cur" == -* ]]; then _oac_offer "${words(SERVICE_FLAGS)}"; return 0; fi
    case "$COMP_CWORD" in
      2) _oac_offer "${words(SERVICE_ACTIONS.map(([name]) => name))}" ;;
      3)
        case "$second" in
          get|set|unset) _oac_offer "${words(SERVICE_KEYS.map(([name]) => name))}" ;;
          *) _oac_offer "${words(SERVICE_ACTIONS.map(([name]) => name))}" ;;
        esac ;;
      4)
        if [ "$second" = "set" ] && { [ "$third" = "remote" ] || [ "$third" = "disabled" ]; }; then
          _oac_offer "true false"
        else
          _oac_offer "${words(SERVICE_FLAGS)}"
        fi ;;
      *) _oac_offer "${words(SERVICE_FLAGS)}" ;;
    esac
    return 0
  fi

  if [ "$first" = "session" ]; then
    if [[ "$cur" == -* ]]; then
      if [ "$second" = "sync" ]; then _oac_offer "${words(SESSION_SYNC_FLAGS)}"; else _oac_offer "${words(SESSION_LIST_FLAGS)}"; fi
      return 0
    fi
    if [ "$COMP_CWORD" -eq 2 ]; then _oac_offer "list sync"; elif [ "$second" = "sync" ]; then _oac_offer "${words(SESSION_SYNC_FLAGS)}"; else _oac_offer "${words(SESSION_LIST_FLAGS)}"; fi
    return 0
  fi

  if [ "$first" = "serve" ]; then _oac_offer "${words(SERVE_FLAGS)}"; return 0; fi
  if [ "$first" = "pair" ]; then _oac_offer "${words(PAIR_FLAGS)}"; return 0; fi
  if [ "$first" = "upgrade" ] || [ "$first" = "update" ]; then _oac_offer "${words(UPGRADE_FLAGS)}"; return 0; fi

  if [[ "$cur" == -* ]]; then
    _oac_offer "${words(TOP_FLAGS)}"
  else
    _oac_offer "${words(TOP_COMMANDS.map(([name]) => name))}"
  fi
}

complete -F _oc_acp_client ${PROGRAMS.join(' ')}
###-end-oc-acp-client-completions-###`;
}

function zshScript(): string {
  const commands = TOP_COMMANDS.map(([name, description]) => `'${name}:${description}'`).join(' ');
  const actions = SERVICE_ACTIONS.map(([name, description]) => `'${name}:${description}'`).join(' ');
  const keys = SERVICE_KEYS.map(([name, description]) => `'${name}:${description}'`).join(' ');
  return `#compdef ${PROGRAMS.join(' ')}
###-begin-oc-acp-client-completions-###
#
# Static completion script for Zsh
#
# Installation:
#   oc-acp-client --completions zsh > ~/.zsh/completions/_oc-acp-client
#   then add ~/.zsh/completions to your fpath
#
_oc_acp_client() {
  local -a commands service_actions service_keys top_flags session_list_flags session_sync_flags serve_flags pair_flags upgrade_flags service_flags shell_values log_values bool_values
  commands=(${commands})
  service_actions=(${actions})
  service_keys=(${keys})
  top_flags=(${TOP_FLAGS.map((value) => `'${value}'`).join(' ')})
  session_list_flags=(${SESSION_LIST_FLAGS.map((value) => `'${value}'`).join(' ')})
  session_sync_flags=(${SESSION_SYNC_FLAGS.map((value) => `'${value}'`).join(' ')})
  serve_flags=(${SERVE_FLAGS.map((value) => `'${value}'`).join(' ')})
  pair_flags=(${PAIR_FLAGS.map((value) => `'${value}'`).join(' ')})
  upgrade_flags=(${UPGRADE_FLAGS.map((value) => `'${value}'`).join(' ')})
  service_flags=(${SERVICE_FLAGS.map((value) => `'${value}'`).join(' ')})
  shell_values=(${SHELL_CHOICES.map((value) => `'${value}'`).join(' ')})
  log_values=(${LOG_LEVELS.map((value) => `'${value}'`).join(' ')})
  bool_values=('true:true' 'false:false')

  local cur prev first second third
  cur="\${words[CURRENT]}"
  prev="\${words[CURRENT-1]}"
  first="\${words[2]:-}"
  second="\${words[3]:-}"
  third="\${words[4]:-}"

  if [[ "$cur" == "--" ]]; then return 0; fi
  case "$prev" in
    --completions) _describe 'shell' shell_values; return 0 ;;
    --log-level) _describe 'level' log_values; return 0 ;;
    --session|--prompt|--server|--web-password|--opencode-bin|--port|--hostname|--limit|--offset|--directory|--width|--match|--exclude|--url) return 0 ;;
  esac

  if [[ "$first" == "service" ]]; then
    if [[ "$cur" == -* ]]; then _describe 'flag' service_flags; return 0; fi
    case "$CURRENT" in
      3) _describe 'action' service_actions ;;
      4) if [[ "$second" == (get|set|unset) ]]; then _describe 'setting' service_keys; else _describe 'action' service_actions; fi ;;
      5) if [[ "$second" == "set" && ( "$third" == "remote" || "$third" == "disabled" ) ]]; then _describe 'value' bool_values; else _describe 'flag' service_flags; fi ;;
      *) _describe 'flag' service_flags ;;
    esac
    return 0
  fi

  if [[ "$first" == "session" ]]; then
    if [[ "$cur" == -* ]]; then
      if [[ "$second" == "sync" ]]; then _describe 'flag' session_sync_flags; else _describe 'flag' session_list_flags; fi
      return 0
    fi
    if [[ "$CURRENT" -eq 3 ]]; then _describe 'verb' 'list:list sync:sync'; elif [[ "$second" == "sync" ]]; then _describe 'flag' session_sync_flags; else _describe 'flag' session_list_flags; fi
    return 0
  fi

  case "$first" in
    serve) _describe 'flag' serve_flags ;;
    pair) _describe 'flag' pair_flags ;;
    upgrade|update) _describe 'flag' upgrade_flags ;;
    *) if [[ "$cur" == -* ]]; then _describe 'flag' top_flags; else _describe 'command' commands; fi ;;
  esac
}

_oc_acp_client "$@"
###-end-oc-acp-client-completions-###`;
}

function fishScript(): string {
  const lines: string[] = [
    '###-begin-oc-acp-client-completions-###',
    '#',
    '# Static completion script for Fish',
    '#',
    '# Installation:',
    '#   oc-acp-client --completions fish > ~/.config/fish/completions/oc-acp-client.fish',
    '#',
    'for cmd in oc-acp-client opencode-acp-client',
    '  complete -c $cmd -f',
  ];
  for (const [name, description] of TOP_COMMANDS) {
    lines.push(`  complete -c $cmd -n '__fish_use_subcommand' -a '${name}' -d '${description}'`);
  }
  lines.push("  complete -c $cmd -n '__fish_seen_subcommand_from service; and not __fish_seen_subcommand_from start restart stop status get set unset' -a '" + SERVICE_ACTIONS.map(([name]) => name).join(' ') + "' -d 'service action'");
  lines.push("  complete -c $cmd -n '__fish_seen_subcommand_from service; and __fish_seen_subcommand_from get set unset' -a '" + SERVICE_KEYS.map(([name]) => name).join(' ') + "' -d 'service setting'");
  lines.push("  complete -c $cmd -n '__fish_seen_subcommand_from service; and __fish_seen_subcommand_from set; and __fish_seen_subcommand_from remote disabled' -a 'true false' -d 'boolean'");
  lines.push("  complete -c $cmd -n '__fish_seen_subcommand_from session; and not __fish_seen_subcommand_from list sync' -a 'list sync' -d 'session action'");
  for (const flag of SESSION_LIST_FLAGS) {
    lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from session; and not __fish_seen_subcommand_from sync' -l ${flag.replace(/^--/, '')} -d 'session list flag'`);
  }
  for (const flag of SESSION_SYNC_FLAGS) {
    lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from session; and __fish_seen_subcommand_from sync' -l ${flag.replace(/^--/, '')} -d 'session sync flag'`);
  }
  for (const flag of SERVE_FLAGS) {
    lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from serve' -l ${flag.replace(/^--/, '')} -d 'serve flag'`);
  }
  for (const flag of PAIR_FLAGS) {
    if (flag.startsWith('--')) lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from pair' -l ${flag.slice(2)} -d 'pair flag'`);
    else lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from pair' -s ${flag.slice(1)} -d 'pair flag'`);
  }
  for (const flag of UPGRADE_FLAGS) {
    lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from upgrade update' -l ${flag.replace(/^--/, '')} -d 'upgrade flag'`);
  }
  for (const flag of SERVICE_FLAGS) {
    lines.push(`  complete -c $cmd -n '__fish_seen_subcommand_from service' -l ${flag.replace(/^--/, '')} -d 'service flag'`);
  }
  lines.push(`  complete -c $cmd -l completions -r -a '${words(SHELL_CHOICES)}' -d 'shell completion script'`);
  lines.push(`  complete -c $cmd -l log-level -r -a '${words(LOG_LEVELS)}' -d 'minimum log level'`);
  for (const flag of TOP_FLAGS.filter((value) => !value.startsWith('--completions') && !value.startsWith('--log-level'))) {
    if (flag.startsWith('--')) lines.push(`  complete -c $cmd -l ${flag.slice(2)} -d 'flag'`);
    else lines.push(`  complete -c $cmd -s ${flag.slice(1)} -d 'flag'`);
  }
  lines.push('end', '###-end-oc-acp-client-completions-###');
  return lines.join('\n');
}

function powershellScript(): string {
  return `###-begin-oc-acp-client-completions-###
#
# Static completion script for PowerShell
#
# Installation:
#   oc-acp-client --completions powershell > oc-acp-client-completion.ps1
#   then add it to your PowerShell profile.
#
Register-ArgumentCompleter -Native -CommandName ${PROGRAMS.map((program) => `'${program}'`).join(',')} -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $words = @($commandAst.CommandElements | ForEach-Object { $_.ToString() })
  if ($words.Count -gt 0) { $words = @($words | Select-Object -Skip 1) }
  if ($wordToComplete -ne '' -and $words.Count -gt 0 -and $words[-1] -eq $wordToComplete) {
    if ($words.Count -eq 1) { $words = @() } else { $words = @($words[0..($words.Count - 2)]) }
  }
  if ($words -contains '--') { return }
  $cur = $wordToComplete
  $first = if ($words.Count -ge 1) { $words[0] } else { '' }
  $second = if ($words.Count -ge 2) { $words[1] } else { '' }
  $third = if ($words.Count -ge 3) { $words[2] } else { '' }
  $prev = if ($words.Count -ge 1) { $words[-1] } else { '' }
  function Offer($items) {
    $items | Where-Object { $_.StartsWith($cur, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
  }
  switch ($prev) {
    '--completions' { Offer @('${SHELL_CHOICES.join("','")}'); return }
    '--log-level' { Offer @('${LOG_LEVELS.join("','")}'); return }
    { $_ -in @('--session','--prompt','--server','--web-password','--opencode-bin','--port','--hostname','--limit','--offset','--directory','--width','--match','--exclude','--url') } { return }
  }
  if ($first -eq 'service') {
    if ($cur.StartsWith('-')) { Offer @('${SERVICE_FLAGS.join("','")}'); return }
    if ($words.Count -le 1) { Offer @('${SERVICE_ACTIONS.map(([name]) => name).join("','")}'); return }
    if ($words.Count -eq 2 -and $second -match '^(get|set|unset)$') { Offer @('${SERVICE_KEYS.map(([name]) => name).join("','")}'); return }
    if ($words.Count -eq 2) { Offer @('${SERVICE_ACTIONS.map(([name]) => name).join("','")}'); return }
    if ($words.Count -eq 3 -and $second -eq 'set' -and $third -in @('remote','disabled')) { Offer @('true','false'); return }
    Offer @('${SERVICE_FLAGS.join("','")}'); return
  }
  if ($first -eq 'session') {
    if ($words.Count -eq 1) { Offer @('list','sync'); return }
    if ($second -eq 'sync') { Offer @('${SESSION_SYNC_FLAGS.join("','")}'); return }
    Offer @('${SESSION_LIST_FLAGS.join("','")}'); return
  }
  if ($first -eq 'serve') { Offer @('${SERVE_FLAGS.join("','")}'); return }
  if ($first -eq 'pair') { Offer @('${PAIR_FLAGS.join("','")}'); return }
  if ($first -eq 'upgrade' -or $first -eq 'update') { Offer @('${UPGRADE_FLAGS.join("','")}'); return }
  if ($cur.StartsWith('-')) { Offer @('${TOP_FLAGS.join("','")}') } else { Offer @('${TOP_COMMANDS.map(([name]) => name).join("','")}') }
}
###-end-oc-acp-client-completions-###`;
}

export function isCompletionShell(value: string): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(value);
}

export function completionScript(shell: CompletionShell): string {
  switch (shell) {
    case 'bash':
    case 'sh':
      return bashScript();
    case 'zsh':
      return zshScript();
    case 'fish':
      return fishScript();
    case 'powershell':
    case 'pwsh':
      return powershellScript();
  }
}
