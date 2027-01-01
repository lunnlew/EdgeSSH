import { usageError } from './errors.mjs';

export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish'];

export const CLI_COMMANDS = [
  'login', 'status', 'logout', 'hosts', 'audit', 'export', 'import', 'exec', 'git-ssh',
  'runbook', 'scheduled', 'history', 'record', 'snippets', 'keychain', 'recordings', 'health', 'forward-rules',
  'alert-channels', 'folder-exports', 'processes', 'logs',
  'forward', 'connect', 'ls', 'get', 'put', 'mkdir', 'rm', 'rmdir', 'mv', 'chown',
  'completions', 'help',
];

export const CLI_OPTIONS = [
  '--url', '--json', '--json-stream', '--timings', '--record', '--stdin', '--stdin-file', '--env', '--timeout',
  '--max-output', '--max-stdin', '--fingerprint', '--jump-fingerprint', '--accept-new',
  '--force', '--recursive', '--preserve-mtime', '--no-preserve-mtime', '--dry-run', '--retries', '--token', '--name', '--passphrase-file',
  '--on-conflict', '--agent', '--agent-socket', '--agent-key', '--host', '--bind',
  '--local', '--socks', '--hosts', '--param', '--command', '--file', '--concurrency',
  '--task-timeout', '--confirm-dangerous', '--limit', '--range', '--enable', '--disable', '--output', '--help',
  '--watch', '--follow', '--lines', '--source', '--path',
];

const FORWARD_SUBCOMMANDS = ['save', 'list', 'run', 'check', 'remove', 'export', 'import'];
const SCHEDULED_SUBCOMMANDS = ['list', 'show', 'toggle', 'run'];
const HISTORY_SUBCOMMANDS = ['list', 'show'];
const RECORD_SUBCOMMANDS = ['export'];
const SNIPPETS_SUBCOMMANDS = ['list', 'show'];
const KEYCHAIN_SUBCOMMANDS = ['list', 'show', 'diagnostics'];
const RECORDINGS_SUBCOMMANDS = ['list', 'show'];
const FORWARD_RULES_SUBCOMMANDS = ['list'];
const ALERT_CHANNELS_SUBCOMMANDS = ['list', 'show', 'routes'];
const FOLDER_EXPORTS_SUBCOMMANDS = ['list', 'show', 'download'];
const LOG_SOURCES = ['auto', 'journal', 'file'];
const IMPORT_CONFLICT_STRATEGIES = ['create', 'skip', 'overwrite', 'rename'];

function bashScript() {
  return `# bash completion for edgessh
_edgessh_completions() {
  local cur prev words cword
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  local commands="${CLI_COMMANDS.join(' ')}"
  local options="${CLI_OPTIONS.join(' ')}"
  if [[ "$prev" == "completions" ]]; then
    COMPREPLY=( $(compgen -W "${COMPLETION_SHELLS.join(' ')}" -- "$cur") )
    return 0
  fi
  if [[ "$prev" == "--on-conflict" ]]; then
    COMPREPLY=( $(compgen -W "${IMPORT_CONFLICT_STRATEGIES.join(' ')}" -- "$cur") )
    return 0
  fi
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$options" -- "$cur") )
    return 0
  fi
  local cmd="\${COMP_WORDS[1]}"
  case "$cmd" in
    forward)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${FORWARD_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    audit)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "verify" -- "$cur") )
        return 0
      fi
      ;;
    scheduled)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${SCHEDULED_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    history)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${HISTORY_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    record)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${RECORD_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    snippets)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${SNIPPETS_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    keychain)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${KEYCHAIN_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    recordings)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${RECORDINGS_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    forward-rules)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${FORWARD_RULES_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    alert-channels)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${ALERT_CHANNELS_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
    folder-exports)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "${FOLDER_EXPORTS_SUBCOMMANDS.join(' ')}" -- "$cur") )
        return 0
      fi
      ;;
  esac
  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    return 0
  fi
  COMPREPLY=( $(compgen -W "$options" -- "$cur") )
}
complete -F _edgessh_completions edgessh
`;
}

function zshScript() {
  const commandLines = CLI_COMMANDS.map(cmd => `    '${cmd}'`).join('\n');
  return `#compdef edgessh
# zsh completion for edgessh
_edgessh() {
  local -a commands
  commands=(
${commandLines}
  )
  local -a options
  options=(
${CLI_OPTIONS.map(option => `    '${option}'`).join('\n')}
  )
  _arguments -C \\
    '(-h --help)'{-h,--help}'[Show help]' \\
    '--json[Exec: one JSON object with stdout/stderr/exitCode]' \\
    '--json-stream[Exec: NDJSON streaming start/stdout/stderr/exit events]' \\
    '--timings[Print connection phase timings to stderr]' \\
    '--record[Record terminal or exec output (encrypted, redacted)]' \\
    '--stdin[Exec: stream local stdin to the remote command]' \\
    '--stdin-file[Exec: stream a local file to the remote command stdin]:file:_files' \\
    '--env[Exec: set an SSH environment variable KEY=VALUE]:env:' \\
    '--timeout[Lifetime in seconds including connection]:seconds:' \\
    '--max-output[Exec output limit in bytes]:bytes:' \\
    '--max-stdin[Exec stdin limit in bytes]:bytes:' \\
    '--fingerprint[Verify a known target host fingerprint]:fingerprint:' \\
    '--jump-fingerprint[Verify a known jump host fingerprint]:fingerprint:' \\
    '--accept-new[Trust and pin first-seen host keys]' \\
    '--force[Allow overwriting files or backup output]' \\
    '(-r --recursive)'{-r,--recursive}'[get/put: recursively transfer a directory tree]' \\
    '--preserve-mtime[get/put: preserve source mtime on the destination (default)]' \\
    '--no-preserve-mtime[get/put: do not set mtime on the destination]' \\
    '--dry-run[import: validate backup without writing]' \\
    '--retries[get/put: retry interrupted transfers]:count:' \\
    '--token[GitHub mode: use an existing CLI token]:token:' \\
    '--name[GitHub login token name]:name:' \\
    '--passphrase-file[export/import: read backup passphrase from file]:file:_files' \\
    '--on-conflict[import: host name conflict strategy]:strategy:(${IMPORT_CONFLICT_STRATEGIES.join(' ')})' \\
    '--agent[Authenticate with the local SSH agent]' \\
    '--agent-socket[SSH agent socket]:path:_files' \\
    '--agent-key[Agent key selector]:selector:' \\
    '--host[git-ssh: saved EdgeSSH host ID/name; folder-exports list: host filter]:host:' \\
    '*--hosts[runbook: host IDs or names (comma-separated, repeatable)]:hosts:' \\
    '*--param[runbook: parameter KEY=VALUE]:param:' \\
    '--command[runbook: inline command instead of saved runbook]:command:' \\
    '--file[runbook: local YAML/JSON runbook file]:file:_files' \\
    '--concurrency[runbook: max concurrent commands 1..5]:count:' \\
    '--task-timeout[runbook: per-command timeout in seconds]:seconds:' \\
    '--confirm-dangerous[runbook: explicitly confirm dangerous commands]' \\
    '--limit[history list / recordings list: page size 1..50]:count:' \\
    '--range[health: history window 24h|7d|30d|90d]:range:(24h 7d 30d 90d)' \\
    '--enable[scheduled toggle: enable the job]' \\
    '--disable[scheduled toggle: disable the job]' \\
    '--watch[processes: keep streaming snapshots until Ctrl+C]' \\
    '--follow[logs: follow new output until Ctrl+C]' \\
    '--lines[logs: initial line count 1..2000]:count:' \\
    '--source[logs: source auto|journal|file]:source:(auto journal file)' \\
    '--path[logs: log file path under /var/log/]:path:' \\
    '(-o --output)'{-o,--output}'[record export: output .cast file]:file:_files' \\
    '--bind[forward: loopback listener address]:address:(127.0.0.1 ::1 localhost)' \\
    '*--local[forward: local TCP listener LOCAL_PORT:REMOTE_HOST:REMOTE_PORT]:mapping:' \\
    '*--socks[forward: loopback SOCKS5 listener]:port:' \\
    '--url[Override saved site]:origin:' \\
    '1:command:->command' \\
    '*::arg:->args'
  case "$state" in
    command)
      _describe 'command' commands
      ;;
    args)
      case "$words[1]" in
        completions)
          _values 'shell' ${COMPLETION_SHELLS.join(' ')}
          ;;
        forward)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'forward command' ${FORWARD_SUBCOMMANDS.join(' ')}
          else
            _files
          fi
          ;;
        audit)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'audit command' verify
          fi
          ;;
        scheduled)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'scheduled command' ${SCHEDULED_SUBCOMMANDS.join(' ')}
          fi
          ;;
        history)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'history command' ${HISTORY_SUBCOMMANDS.join(' ')}
          fi
          ;;
        record)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'record command' ${RECORD_SUBCOMMANDS.join(' ')}
          fi
          ;;
        snippets)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'snippets command' ${SNIPPETS_SUBCOMMANDS.join(' ')}
          fi
          ;;
        keychain)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'keychain command' ${KEYCHAIN_SUBCOMMANDS.join(' ')}
          fi
          ;;
        recordings)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'recordings command' ${RECORDINGS_SUBCOMMANDS.join(' ')}
          fi
          ;;
        forward-rules)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'forward-rules command' ${FORWARD_RULES_SUBCOMMANDS.join(' ')}
          fi
          ;;
        alert-channels)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'alert-channels command' ${ALERT_CHANNELS_SUBCOMMANDS.join(' ')}
          fi
          ;;
        folder-exports)
          if [[ $CURRENT -eq 2 ]]; then
            _values 'folder-exports command' ${FOLDER_EXPORTS_SUBCOMMANDS.join(' ')}
          else
            _files
          fi
          ;;
        export|import)
          _files
          ;;
      esac
      ;;
  esac
}
compdef _edgessh edgessh
`;
}

function fishScript() {
  const lines = ['# fish completion for edgessh'];
  const descriptions = {
    login: 'Open browser login and save site',
    status: 'Show authenticated workspace',
    logout: 'Forget local CLI configuration',
    hosts: 'List hosts (JSON, no credentials)',
    audit: 'Verify the account audit log hash chain',
    export: 'Encrypted backup of hosts, credentials and keychain',
    import: 'Restore hosts/keychain from encrypted backup',
    exec: 'Run once, preserve SSH exit code',
    'git-ssh': 'Git SSH transport adapter',
    runbook: 'Run a parameterized runbook across multiple hosts',
    scheduled: 'List, show, toggle or run scheduled batch jobs',
    history: 'List batch execution history or show one job',
    record: 'Export a session recording as asciicast v2 (.cast)',
    snippets: 'List or show saved snippets (read-only)',
    keychain: 'List keychain metadata, show one key or run diagnostics (read-only)',
    recordings: 'List recordings or show one recording summary (read-only)',
    health: 'Show host health history summary (read-only)',
    'forward-rules': 'List cloud port-forward rules metadata (read-only)',
    'alert-channels': 'List/show alert channels or event routes (read-only, masked URLs)',
    'folder-exports': 'List/show folder export tasks or stream-download a ready ZIP',
    processes: 'Show a process snapshot or watch snapshots (read-only)',
    logs: 'Read or follow process logs (journal/file, read-only)',
    forward: 'Loopback TCP/SOCKS5 forwarding or saved profiles',
    connect: 'Interactive terminal',
    ls: 'List remote directory',
    get: 'Download file or directory tree (--recursive)',
    put: 'Upload file or directory tree (--recursive)',
    mkdir: 'Create directory',
    rm: 'Remove file',
    rmdir: 'Remove empty directory',
    mv: 'Rename remote path',
    chown: 'Change remote owner/group (numeric uid/gid)',
    completions: 'Print shell completion script',
    help: 'Show help',
  };
  for (const command of CLI_COMMANDS) {
    lines.push(`complete -c edgessh -n '__fish_use_subcommand' -a '${command}' -d '${descriptions[command] ?? ''}'`);
  }
  const optionDescriptions = {
    '--json': 'Exec: one JSON result object',
    '--json-stream': 'Exec: NDJSON streaming events',
    '--timings': 'Print connection phase timings to stderr',
    '--record': 'Record terminal or exec output',
    '--stdin': 'Exec: stream local stdin',
    '--stdin-file': 'Exec: stream a local file to stdin',
    '--env': 'Exec: SSH environment variable KEY=VALUE',
    '--timeout': 'Lifetime in seconds including connection',
    '--max-output': 'Exec output limit in bytes',
    '--max-stdin': 'Exec stdin limit in bytes',
    '--fingerprint': 'Verify target host fingerprint',
    '--jump-fingerprint': 'Verify jump host fingerprint',
    '--accept-new': 'Trust first-seen host keys',
    '--force': 'Allow overwriting files or backup output',
    '--recursive': 'get/put: recursively transfer a directory tree',
    '--preserve-mtime': 'get/put: preserve source mtime (default)',
    '--no-preserve-mtime': 'get/put: do not preserve mtime',
    '--dry-run': 'import: validate without writing',
    '--retries': 'get/put: retry interrupted transfers',
    '--token': 'GitHub mode: existing CLI token (needs credentials for saved hosts)',
    '--passphrase-file': 'export/import: read passphrase from file',
    '--on-conflict': 'import: host name conflict strategy',
    '--agent': 'Use local SSH agent',
    '--agent-socket': 'SSH agent socket path',
    '--agent-key': 'Agent key selector',
    '--host': 'git-ssh: saved host ID or name; folder-exports list: host filter',
    '--watch': 'processes: keep streaming snapshots until Ctrl+C',
    '--follow': 'logs: follow new output until Ctrl+C',
    '--lines': 'logs: initial line count 1..2000',
    '--source': 'logs: source auto|journal|file',
    '--path': 'logs: log file path under /var/log/',
    '--hosts': 'runbook: host IDs or names',
    '--param': 'runbook: parameter KEY=VALUE',
    '--command': 'runbook: inline command',
    '--file': 'runbook: local YAML/JSON runbook file',
    '--concurrency': 'runbook: max concurrent commands 1..5',
    '--task-timeout': 'runbook: per-command timeout in seconds',
    '--confirm-dangerous': 'runbook: confirm dangerous commands',
    '--limit': 'history list / recordings list: page size 1..50',
    '--range': 'health: history window 24h|7d|30d|90d',
    '--enable': 'scheduled toggle: enable the job',
    '--disable': 'scheduled toggle: disable the job',
    '--output': 'record export: output .cast file',
    '--bind': 'forward: loopback bind address',
    '--local': 'forward: LOCAL_PORT:REMOTE_HOST:REMOTE_PORT',
    '--socks': 'forward: loopback SOCKS5 port',
    '--url': 'Override saved site origin',
  };
  for (const option of CLI_OPTIONS) {
    const long = option.slice(2);
    const flags = option === '--help' ? '-s h -l help' : option === '--recursive' ? '-s r -l recursive' : `-l ${long}`;
    const needsArg = ['url', 'stdin-file', 'env', 'timeout', 'max-output', 'max-stdin', 'fingerprint', 'jump-fingerprint',
      'retries', 'token', 'name', 'passphrase-file', 'on-conflict', 'agent-socket', 'agent-key', 'host', 'bind', 'local', 'socks',
      'hosts', 'param', 'command', 'file', 'concurrency', 'task-timeout', 'limit', 'output', 'lines', 'source', 'path']
      .includes(long) ? ' -r' : '';
    const description = optionDescriptions[option] ?? 'Show help';
    const values = option === '--on-conflict'
      ? ` -x -a '${IMPORT_CONFLICT_STRATEGIES.join(' ')}'`
      : option === '--range' ? ` -x -a '${['24h', '7d', '30d', '90d'].join(' ')}'`
        : option === '--source' ? ` -x -a '${LOG_SOURCES.join(' ')}'` : '';
    lines.push(`complete -c edgessh ${flags}${needsArg}${values} -d '${description}'`);
  }
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from completions' -a '${COMPLETION_SHELLS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from forward' -n 'not __fish_seen_subcommand_from ${FORWARD_SUBCOMMANDS.join(' ')}' -a '${FORWARD_SUBCOMMANDS.join(' ')}'`);
  lines.push("complete -c edgessh -n '__fish_seen_subcommand_from audit' -a 'verify'");
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from scheduled' -n 'not __fish_seen_subcommand_from ${SCHEDULED_SUBCOMMANDS.join(' ')}' -a '${SCHEDULED_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from history' -n 'not __fish_seen_subcommand_from ${HISTORY_SUBCOMMANDS.join(' ')}' -a '${HISTORY_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from record' -n 'not __fish_seen_subcommand_from ${RECORD_SUBCOMMANDS.join(' ')}' -a '${RECORD_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from snippets' -n 'not __fish_seen_subcommand_from ${SNIPPETS_SUBCOMMANDS.join(' ')}' -a '${SNIPPETS_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from keychain' -n 'not __fish_seen_subcommand_from ${KEYCHAIN_SUBCOMMANDS.join(' ')}' -a '${KEYCHAIN_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from recordings' -n 'not __fish_seen_subcommand_from ${RECORDINGS_SUBCOMMANDS.join(' ')}' -a '${RECORDINGS_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from forward-rules' -n 'not __fish_seen_subcommand_from ${FORWARD_RULES_SUBCOMMANDS.join(' ')}' -a '${FORWARD_RULES_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from alert-channels' -n 'not __fish_seen_subcommand_from ${ALERT_CHANNELS_SUBCOMMANDS.join(' ')}' -a '${ALERT_CHANNELS_SUBCOMMANDS.join(' ')}'`);
  lines.push(`complete -c edgessh -n '__fish_seen_subcommand_from folder-exports' -n 'not __fish_seen_subcommand_from ${FOLDER_EXPORTS_SUBCOMMANDS.join(' ')}' -a '${FOLDER_EXPORTS_SUBCOMMANDS.join(' ')}'`);
  return `${lines.join('\n')}\n`;
}

export function completionsScript(shell) {
  if (!COMPLETION_SHELLS.includes(shell)) {
    throw usageError(`Unsupported shell: ${shell}. Supported shells: ${COMPLETION_SHELLS.join(', ')}`);
  }
  if (shell === 'bash') return bashScript();
  if (shell === 'zsh') return zshScript();
  return fishScript();
}
