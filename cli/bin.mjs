#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { clearAccessTokenCache, cloudflared, githubBrowserLogin, health, loadConfig, openAuthSession, saveConfig, saveToken, siteOrigin, updateAuthCache } from './lib/config.mjs';
import { Client } from './lib/client.mjs';
import { connect, execute, gitHostSelector, hostByName, sftp, terminal, validateGitRemoteCommand, EXEC_DEFAULT_OUTPUT_BYTES, EXEC_DEFAULT_STDIN_BYTES, EXEC_MAX_OUTPUT_BYTES, EXEC_MAX_STDIN_BYTES } from './lib/operations.mjs';
import { downloadResumable, downloadToStdoutResumable, uploadResumable } from './lib/transfer.mjs';
import { downloadRecursive, uploadRecursive } from './lib/recursive-transfer.mjs';
import { openAgentIdentity } from './lib/agent.mjs';
import {
  checkForwardPorts, forward, parseForwardConfig, parseForwardRulesBundle, parseSavedForwardProfile,
  serializeForwardRulesBundle, validateForwardProfileName, validateForwardRuleEntry,
} from './lib/forward.mjs';
import { createBackup, IMPORT_CONFLICT_STRATEGIES, resolveBackupPassphrase, restoreBackup } from './lib/backup.mjs';
import { completionsScript } from './lib/completions.mjs';
import {
  buildRunbookRequest, parseRunbookHosts, parseRunbookInteger, parseRunbookParams, readRunbookFile, runbookBatchFailed,
  RUNBOOK_DEFAULT_CONCURRENCY, RUNBOOK_DEFAULT_OUTPUT_BYTES, RUNBOOK_DEFAULT_TASK_TIMEOUT_SECONDS,
  RUNBOOK_DEFAULT_TIMEOUT_SECONDS, RUNBOOK_MAX_CONCURRENCY, RUNBOOK_MAX_OUTPUT_BYTES, RUNBOOK_MAX_TASK_TIMEOUT_SECONDS,
} from './lib/runbook.mjs';
import { buildScheduledRequest, parseScheduledArgs, scheduledRunFailed } from './lib/scheduled.mjs';
import { buildHistoryRequest, parseHistoryArgs } from './lib/history.mjs';
import { parseRecordArgs } from './lib/record.mjs';
import {
  executeReadonlyQuery, formatAuditVerify, parseForwardRulesArgs, parseHealthArgs, parseKeychainArgs, parseRecordingsArgs,
  parseSnippetsArgs,
} from './lib/queries.mjs';
import {
  downloadFolderExport, executeObservabilityQuery, parseAlertChannelsArgs, parseFolderExportsArgs, parseLogsArgs,
  parseProcessesArgs, runProcessLogs, runProcessSnapshot,
} from './lib/observability-queries.mjs';
import { CliTiming, timingEnabled } from './lib/timing.mjs';
import { clearDnsCache } from './lib/transport.mjs';
import { DaemonClient } from './lib/daemon-client.mjs';
import { daemonCliVersion } from './lib/daemon.mjs';
import { cliError, commandErrorKind, exitCodeForKind, usageError, withErrorKind } from './lib/errors.mjs';

const help = `EdgeSSH CLI — Node.js >=22.12 (cloudflared required for Cloudflare Access mode)

  edgessh login --url https://ssh.example.com [--name <label>]  Open browser login and save site
  edgessh status                             Show authenticated workspace
  edgessh logout                             Forget local CLI configuration
  edgessh hosts                              List hosts (JSON; includes group/tags/locationHostId, no credentials)
  edgessh audit verify [--json]              Verify the account audit log hash chain
  edgessh export <file>                      Encrypted backup of hosts, credentials and keychain
  edgessh import <file> [--dry-run] [--on-conflict create|skip|overwrite|rename]
                                             Restore hosts/keychain from encrypted backup
  edgessh exec <host> -- '<command>'          Run once, preserve SSH exit code (stdin EOF by default)
  edgessh runbook <name> --hosts h1,h2 --param KEY=VALUE [--param ...]
                                             Run a parameterized runbook across hosts in parallel
  edgessh runbook --command '<command>' --hosts h1,h2
                                             Run one command across hosts in parallel
  edgessh runbook --file runbook.yaml --hosts h1,h2 [--param KEY=VALUE]
                                             Run a local YAML/JSON runbook file across hosts in parallel
  edgessh scheduled list                     List scheduled batch jobs (JSON)
  edgessh scheduled show <jobId>             Show one scheduled job with decrypted source and params (JSON)
  edgessh scheduled toggle <jobId> --enable|--disable
                                             Enable or disable one scheduled job (JSON)
  edgessh scheduled run <jobId>              Run one scheduled job now and print its run summary (JSON)
  edgessh history list [--limit N]           List batch execution history (JSON, limit 1..50)
  edgessh history show <jobId>               Show one batch job with per-host truncated output (JSON)
  edgessh record export <id> -o <file.cast>  Export one recording as asciicast v2 (.cast; '-' = stdout)
  edgessh snippets list [--json]             List saved snippets (read-only)
  edgessh snippets show <id|name> [--json]   Show one saved snippet (read-only)
  edgessh keychain list [--json]             List keychain metadata (never private keys or passphrases)
  edgessh keychain show <id> [--json]        Show one keychain key metadata (never private keys or passphrases)
  edgessh keychain diagnostics [--json]      Read-only keychain diagnostics (may require step-up)
  edgessh recordings list [--limit N] [--json]
                                             List unexpired recordings metadata (read-only, no export)
  edgessh recordings show <id> [--json]      Show recording metadata and event summary (no export)
  edgessh health <host> [--range 24h|7d|30d|90d] [--json]
                                             Show host health history summary (read-only)
  edgessh forward-rules list [--json]        List cloud port-forward rules metadata (no credentials)
  edgessh alert-channels list|routes [--json]
  edgessh alert-channels show <id> [--json]  Read-only alert channels and event routes (masked URLs only)
  edgessh folder-exports list [--host <selector>] [--json]
  edgessh folder-exports show <id> [--json]  Read-only background folder export task status
  edgessh folder-exports download <id> <local> [--force]
                                             Stream a ready export ZIP to a local file ('-' = stdout)
  edgessh processes [snapshot] <host> [--json] [--watch]
                                             Read-only process snapshot (--watch refreshes until Ctrl+C)
  edgessh logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]
                                             Read or follow process logs (journal/file; Ctrl+C stops cleanly)
  edgessh git-ssh --host <host>              Git SSH transport adapter over bounded streaming exec
  edgessh forward <host> --local 8080:127.0.0.1:80 [--socks 1080] [--remote 8080:127.0.0.1:80]
                                              Local TCP/SOCKS5 loopback forwarding and remote (-R) reverse tunnel (Ctrl+C exits)
  edgessh forward save <name> <host> --local ... [--socks ...] [--remote ...]  Save a named forwarding profile locally
  edgessh forward list                       List saved forwarding profiles
  edgessh forward run <name>                 Run a saved forwarding profile
  edgessh forward check <name>               Check saved profile host resolution and local port availability
  edgessh forward remove <name>              Delete a saved forwarding profile
  edgessh forward export <file>              Export cloud forward rules to an interchange file ('-' = stdout)
  edgessh forward import <file>              Import cloud forward rules from an interchange file ('-' = stdin)
  edgessh connect <host>                     Interactive terminal (Ctrl+] exits)
  edgessh ls <host> [path]                    List remote directory
  edgessh get <host> <remote> <local>         Download file (2 GiB max; '-' writes raw bytes to stdout)
  edgessh get <host> <remoteDir> <localDir> --recursive
                                             Download a remote directory tree (max 5000 files)
  edgessh put <host> <local> <remote>         Upload file (2 GiB max)
  edgessh put <host> <localDir> <remoteDir> --recursive
                                             Upload a local directory tree (max 5000 files)
  edgessh mkdir <host> <path>                 Create directory
  edgessh rm <host> <path>                    Remove file
  edgessh rmdir <host> <path>                 Remove empty directory
  edgessh mv <host> <old> <new>               Rename remote path
  edgessh chown <host> <path> <uid> [gid]     Change remote owner/group (numeric ids; needs root/CAP_CHOWN)
  edgessh completions <bash|zsh|fish>         Print a shell completion script (eval or install it)

Host: exact ID or unique name. Mesh and multi-hop ProxyJump hosts are supported.
Options:
  --record                 Record terminal or exec output (encrypted, redacted, bounded)
  --timings                Print connection phase timings to stderr (or set EDGESSH_TIMING=1)
  --no-daemon              Disable the local connection-pool daemon and dial directly
                            (or set EDGESSH_NO_DAEMON=1)
  --json                   Exec: one JSON object with stdout/stderr/exitCode
  --json-stream            Exec: NDJSON events on stdout (start/stdout/stderr/exit/error; data is base64)
  --stdin                  Exec: stream local stdin to the remote command (16 MiB default max)
  --stdin-file <file>      Exec: stream a local file to the remote command's stdin
  --timeout <seconds>      Lifetime including connection (exec:60, get/put:21600, others:600)
                          get/put allow 1..86400; other commands allow 1..600
  --max-output <bytes>     Exec output limit, default 1048576, max 67108864
  --max-stdin <bytes>      Exec stdin limit with --stdin/--stdin-file, default 16777216, max 67108864
  --env <KEY=VALUE>        Exec: set an SSH environment variable (repeatable, observable only if sshd allows it)
  --fingerprint <SHA256:…> Verify a known target host fingerprint
  --jump-fingerprint <SHA256:…> Verify a known jump host fingerprint
  --accept-new             Explicitly trust and pin first-seen host keys
  --force                  Allow get/put to replace an existing file; export: overwrite backup file
  --recursive, -r          get/put: recursively transfer a directory tree (skips symlinks/special files,
                            max 5000 files/directories, existing files need --force, not with get ... -)
  --preserve-mtime         get/put: preserve source mtime on the destination (default)
  --no-preserve-mtime      get/put: do not set mtime on the destination
  --dry-run                import: validate backup without creating hosts/keys
  --on-conflict <mode>     import: create (default, always new hosts) | skip | overwrite | rename
  --retries <n>            get/put: retry interrupted transfers up to n times (default 3, 0..10)
  --token <token>          GitHub mode: use an existing CLI token (non-interactive; needs credentials action for saved host credentials)
  --name <label>           GitHub login: name the issued CLI token (1-80 chars, default "CLI 登录")
  --passphrase-file <file> export/import: read backup passphrase from file (or EDGESSH_BACKUP_PASSPHRASE env; 12+ bytes)
  --agent                  Authenticate with the local SSH agent (private key stays local)
  --agent-socket <path>    SSH agent socket (default $SSH_AUTH_SOCK / Windows OpenSSH agent pipe)
  --agent-key <selector>   Agent key by SHA256 fingerprint, comment, or base64 public key (when multiple)
  --url <origin>           Override saved site (credentials remain origin-bound)
  --host <host>            git-ssh: saved EdgeSSH host ID/name; folder-exports list: host ID/name filter
  --hosts <list>           runbook: comma-separated host IDs/names (repeatable, max 20)
  --param <KEY=VALUE>      runbook: parameter value (repeatable)
  --command <command>      runbook: inline command instead of a saved runbook
  --file <path>            runbook: local YAML/JSON runbook file sent as inline runbook text (max 64 KiB)
  --concurrency <n>        runbook: max concurrent commands 1..5 (default 4)
  --task-timeout <seconds> runbook: per-command timeout 1..300 (default 30)
  --confirm-dangerous      runbook: explicitly confirm commands detected as dangerous (OTP disabled mode)
  --limit <n>              history list / recordings list: page size 1..50 (default 20)
  --range <range>          health: history window 24h|7d|30d|90d (default 7d)
  --watch                  processes: keep streaming snapshots until Ctrl+C
  --lines <n>              logs: initial line count 1..2000 (default 200)
  --follow                 logs: follow new output until Ctrl+C or server limit
  --source <source>        logs: auto (default) | journal | file
  --path <path>            logs: /var/log/... file path when source is file (auto uses journal first, then this path if set)
  -o, --output <file>      record export: output .cast file ('-' = stdout)
  --enable                 scheduled toggle: enable the job
  --disable                scheduled toggle: disable the job
  --bind <address>         forward: loopback listener address 127.0.0.1|::1|localhost (default 127.0.0.1)
  --local <port:host:port> forward: local TCP listener to remote target (repeatable; IPv6 host in brackets; port 0 = ephemeral)
  --socks <port>           forward: loopback SOCKS5 listener (CONNECT only; repeatable; port 0 = ephemeral)
  --remote <[bind:]port:host:port>
                           forward: remote listener on the SSH server bridged to a loopback/intranet local
                           target, like ssh -R (repeatable; target IPv6 in brackets; bind address in
                           brackets, default 127.0.0.1; remote port 0 = server-assigned)

No remote polling or background retries. An optional local connection-pool daemon (reuses TLS/HTTP/DNS and relays WebSockets across CLI invocations) starts on demand; disable it with --no-daemon or EDGESSH_NO_DAEMON=1. Remote commands are not retried; get/put transfers reconnect and resume automatically.
git-ssh is meant for GIT_SSH_COMMAND or core.sshCommand with GIT_SSH_VARIANT=simple (or git config ssh.variant simple):
  GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' git clone git@github.com:org/repo.git
Git's remote host/user/port are ignored; only git-upload-pack and git-receive-pack run over raw binary exec.
Its default exec limit is 64 MiB input and 64 MiB combined stdout+stderr output, with a 600 second timeout; no automatic retry or Git LFS authentication.
forward listens only on loopback (never exposes a LAN port), reuses one SSH forward session for up to 24 concurrent
connections with 256 KiB per-direction flow-control windows, and exits with Ctrl+C or --timeout (max 600s).
It supports TCP local forwards, SOCKS5 CONNECT, and remote (-R) reverse tunnels; UDP and background operation are
not supported. --remote BIND:PORT:HOST:PORT asks the SSH server to listen (tcpip-forward, server-side
AllowTcpForwarding/GatewayPorts/PermitListen apply) and bridges incoming forwarded-tcpip channels to the local
loopback/intranet target; a rejected bind fails the run, and the target must be loopback or an intranet address.
Named profiles are stored in the local CLI config (forwards map, no secrets); forward run reconnects using the saved
host selector and fails with [auth]/[remote] if the session token or saved host is no longer valid, and with [usage]
if a saved local port is already in use (listeners are bound only after the SSH session is ready).
forward check verifies saved host resolution, whether each local port can be bound, and validates --remote
listeners (no SSH session is opened), prints a JSON report on stdout,
and exits 0 when healthy or 4 when a check fails (auth errors still exit 3).
forward export pulls the encrypted cloud rules into a versioned interchange file; forward import validates that file and
creates the rules in the cloud (per-rule results on stdout, exit 4 when any rule fails). The interchange format is
edgessh-forward-rules v1; import never touches local profile storage.
get/put copy one regular file: new targets use source mode bits minus the receiver umask, overwrites keep existing target
permissions, and timestamps are preserved by default (SETSTAT/utimes best-effort; disable with --no-preserve-mtime).
Directories/special files and remote symlink overwrite targets are rejected.
With --recursive/-r, get/put copy a whole directory tree (at most 5000 files and 5000 directories; each file still
2 GiB max). Symlinks and special files are skipped and counted (never followed). Existing destination files abort
the transfer unless --force is given (then they are overwritten with the same single-file rules). Remote directory
permissions are applied to new local directories (mode bits minus umask); root directory mode is best-effort from
the parent listing. Entries whose names escape the destination (.., absolute paths, separators) are rejected.
Progress goes to stderr (suppressed with --json); stdout prints one summary JSON object
{"files","directories","skipped","bytes"} (plus "errors":[{"path","message"}] on failure) and the command exits
non-zero after aborting at the first failed file. SFTP/list errors keep the existing get/put error kinds.
--passphrase-file and EDGESSH_BACKUP_PASSPHRASE supply the client-side encryption passphrase for
export/import (never sent to the server). Backups contain decrypted host credentials and keychain
private keys encrypted locally with scrypt + AES-256-GCM; keep the file and passphrase separate.
Import is non-transactional; the default --on-conflict create always creates new hosts/keys (legacy behavior).
skip/overwrite/rename match existing hosts by name; overwrite sends PUT /api/hosts/:id (old keychain entries are kept),
rename appends " (imported)"/" (imported N)". Per-item results are reported in JSON; failed items do not stop the rest
(exit 4, or 3 on auth failures) and can leave partial hosts/keychain entries. Use --dry-run to validate without writing.
--json-stream emits one JSON object per line on stdout: {"type":"start",host,hostId,command}, stdout/stderr chunks as
{"type":"stdout|stderr","encoding":"base64","data":"..."} in arrival order with backpressure, {"type":"exit",exitCode,signal,bytes},
or a final {"type":"error","error","kind"} with the usual CLI error kind/exit code. --json and --json-stream are mutually exclusive.
--agent uses your local SSH agent for public-key authentication; the private key never leaves this machine.
ProxyJump hops keep using their saved credentials while the target host can use --agent. Pass --agent-key when the agent has multiple identities.
logout forgets CLI settings; cloudflared's shared token cache is separate.
GitHub CLI tokens read saved host/jump credentials only with the credentials action (or manage);
connect/exec/sftp alone authorize SSH/SFTP sessions but not the credentials endpoint. Tokens issued by
browser login include every action; tokens created in the web UI need credentials selected explicitly.
runbook --file reads the local file (max 64 KiB) and sends it as inline runbook text; YAML/JSON syntax and
runbook limits are validated by the server, so its RunbookError message is passed through unchanged.
scheduled and history print JSON on stdout and use the same CLI token as the web UI (audit source cli:<token name>);
scheduled endpoints are manage-scoped server-side, and scheduled run exits 4 unless the run summary status is ok.
CLI errors: exit 2 usage, 3 auth, 4 remote, 5 transfer (stderr has [kind]); --json adds {"error","kind"}. exec preserves remote 0..255.
alert-channels and folder-exports list/show only issue GET requests (read token; download needs sftp and step-up) and never print raw webhook URLs or tokens.
folder-exports download streams to a temporary .part file before atomic rename; local overwrite/IO errors use [transfer] exit 5; HTTP 401/403 stay [auth] 3.
processes and logs reuse POST /api/connect (mode connect -> connect token action) plus the process_attach WebSocket (/api/processes requires manage); never sends process_kill.
processes --json prints the raw snapshot object (NDJSON one line per snapshot with --watch); logs --json prints NDJSON start/chunk/end events; log errors map path_not_allowed/invalid_request to usage 2 and remote failures to remote 4.
`;
function parseEnvOptions(values) {
  if (values === undefined) return undefined;
  const entries = Array.isArray(values) ? values : [values];
  if (entries.length > 32) throw usageError('--env supports at most 32 variables');
  const env = {};
  let totalBytes = 0;
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator <= 0) throw usageError('--env must use KEY=VALUE');
    const name = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) {
      throw usageError(`Invalid --env variable name: ${name}`);
    }
    if (Object.hasOwn(env, name)) throw usageError(`Duplicate --env variable: ${name}`);
    if (value.includes('\0')) throw usageError('--env value cannot contain NUL');
    const valueBytes = Buffer.byteLength(value);
    if (valueBytes > 4096) throw usageError(`--env value exceeds 4096 bytes: ${name}`);
    totalBytes += Buffer.byteLength(name) + valueBytes;
    if (totalBytes > 8192) throw usageError('--env variables exceed 8192 bytes total');
    env[name] = value;
  }
  return env;
}

function configForwards(config) {
  return config.forwards && typeof config.forwards === 'object' && !Array.isArray(config.forwards) ? config.forwards : {};
}

function sanitizeJumpMetadata(jump) {
  if (!jump || typeof jump !== 'object' || Array.isArray(jump)) return undefined;
  return {
    host: jump.host,
    port: jump.port,
    username: jump.username,
    authMethod: jump.authMethod,
    ...(typeof jump.keychainId === 'string' && jump.keychainId ? { keychainId: jump.keychainId } : {}),
    ...(typeof jump.certificate === 'string' && jump.certificate ? { certificate: jump.certificate } : {}),
    fingerprint: typeof jump.fingerprint === 'string' ? jump.fingerprint : '',
    ...(typeof jump.hostCaKey === 'string' && jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    ...(typeof jump.hostPublicKey === 'string' && jump.hostPublicKey ? { hostPublicKey: jump.hostPublicKey } : {}),
    hasCredential: jump.hasCredential === true,
    ...(jump.jump ? { jump: sanitizeJumpMetadata(jump.jump) } : {}),
  };
}

function sanitizeHostListEntry(host) {
  const tags = Array.isArray(host?.tags) ? host.tags.filter((tag) => typeof tag === 'string') : [];
  const updatedAt = typeof host?.updatedAt === 'number' && Number.isFinite(host.updatedAt) ? host.updatedAt : undefined;
  const jump = sanitizeJumpMetadata(host?.jump);
  return {
    id: host?.id,
    name: host?.name,
    group: host?.group,
    host: host?.host,
    port: host?.port,
    username: host?.username,
    authMethod: host?.authMethod,
    hasCredential: host?.hasCredential,
    fingerprint: host?.fingerprint,
    ...(tags.length ? { tags } : {}),
    ...(typeof host?.locationHostId === 'string' && host.locationHostId ? { locationHostId: host.locationHostId } : {}),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(jump ? { jump } : {}),
  };
}

async function readForwardRulesInput(file) {
  if (file === '-') {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    return text;
  }
  try { return await readFile(file, 'utf8'); }
  catch (error) { throw withErrorKind(error, 'usage'); }
}

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { process.exitCode = signal === 'SIGINT' ? 130 : 143; controller.abort(new Error('Interrupted')); });
let client, timer, agentIdentity = null, command, json = false, jsonStream = false;
try {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      url: { type: 'string' }, json: { type: 'boolean' }, 'json-stream': { type: 'boolean' }, record: { type: 'boolean' }, timings: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      'no-daemon': { type: 'boolean' },
      timeout: { type: 'string' }, 'max-output': { type: 'string' }, 'max-stdin': { type: 'string' }, stdin: { type: 'boolean' }, 'stdin-file': { type: 'string' }, env: { type: 'string', multiple: true }, fingerprint: { type: 'string' },
      'jump-fingerprint': { type: 'string' }, token: { type: 'string' }, name: { type: 'string' },
      agent: { type: 'boolean' }, 'agent-socket': { type: 'string' }, 'agent-key': { type: 'string' },
      bind: { type: 'string' }, local: { type: 'string', multiple: true }, socks: { type: 'string', multiple: true },
      remote: { type: 'string', multiple: true },
      'passphrase-file': { type: 'string' }, host: { type: 'string' },
      'accept-new': { type: 'boolean' }, force: { type: 'boolean' }, recursive: { type: 'boolean', short: 'r' }, 'dry-run': { type: 'boolean' },
      'preserve-mtime': { type: 'boolean' }, 'no-preserve-mtime': { type: 'boolean' },
      'on-conflict': { type: 'string' },
      retries: { type: 'string' },
      hosts: { type: 'string', multiple: true }, param: { type: 'string', multiple: true },
      command: { type: 'string' }, file: { type: 'string' }, concurrency: { type: 'string' }, 'task-timeout': { type: 'string' },
      'confirm-dangerous': { type: 'boolean' },
      limit: { type: 'string' }, range: { type: 'string' }, enable: { type: 'boolean' }, disable: { type: 'boolean' },
      output: { type: 'string', short: 'o' },
      watch: { type: 'boolean' }, follow: { type: 'boolean' }, lines: { type: 'string' },
      source: { type: 'string' }, path: { type: 'string' },
    } });
  } catch (error) { throw withErrorKind(error, 'usage'); }
  const options = parsed.values;
  json = options.json || false;
  const wantsJsonStream = options['json-stream'] === true;
  const [parsedCommand, ...args] = parsed.positionals;
  command = parsedCommand;
  if (!command || options.help || command === 'help') { process.stdout.write(help); }
  else {
    const forwardSubcommands = new Set(['save', 'list', 'run', 'check', 'remove', 'export', 'import']);
    const forwardSub = command === 'forward' && args.length > 0 && forwardSubcommands.has(args[0]) ? args[0] : null;
    const auditSub = command === 'audit' && args.length > 0 && args[0] === 'verify' ? 'verify' : null;
    const arity = {
      login: [0, 0], logout: [0, 0], status: [0, 0], hosts: [0, 0], audit: [1, 1], export: [1, 1], import: [1, 1], exec: [2, 2], 'git-ssh': [2, 2],
      runbook: [0, 1], scheduled: [0, 2], history: [0, 2], record: [2, 2],
      snippets: [1, 2], keychain: [1, 2], recordings: [1, 2], health: [1, 1], 'forward-rules': [1, 2],
      'alert-channels': [1, 3], 'folder-exports': [1, 4], processes: [1, 2], logs: [2, 2],
      connect: [1, 1], ls: [1, 2], get: [3, 3], put: [3, 3], mkdir: [2, 2], rm: [2, 2], rmdir: [2, 2], mv: [3, 3],
      chown: [3, 4], completions: [1, 1],
    }[command] ?? (command === 'forward'
      ? (forwardSub === 'save' ? [3, 3] : forwardSub === 'list' ? [1, 1] : forwardSub === null ? [1, 1] : [2, 2])
      : null);
    if (!arity || args.length < arity[0] || args.length > arity[1]) throw usageError('Invalid command or arguments. Run edgessh --help');
    if (command === 'audit' && auditSub !== 'verify') throw usageError('Usage: edgessh audit verify');
    if (wantsJsonStream && command !== 'exec') throw usageError('--json-stream is only valid with exec');
    if (wantsJsonStream && json) throw usageError('Use either --json or --json-stream, not both');
    jsonStream = wantsJsonStream;
    const gitSsh = command === 'git-ssh';
    const forwardCommand = command === 'forward';
    const legacyForward = forwardCommand && forwardSub === null;
    const forwardSave = forwardCommand && forwardSub === 'save';
    const forwardList = forwardCommand && forwardSub === 'list';
    const forwardRun = forwardCommand && forwardSub === 'run';
    const forwardCheck = forwardCommand && forwardSub === 'check';
    const forwardRemove = forwardCommand && forwardSub === 'remove';
    const forwardExport = forwardCommand && forwardSub === 'export';
    const forwardImport = forwardCommand && forwardSub === 'import';
    if ((legacyForward || forwardRun) && options.json) throw usageError('--json is not valid with forward (it writes local addresses to stderr)');
    if (forwardCommand && options.force) throw usageError('--force is not valid with forward');
    if (!forwardCommand && (options.bind !== undefined || options.local !== undefined || options.socks !== undefined || options.remote !== undefined)) {
      throw usageError('--bind, --local, --socks and --remote are only valid with forward');
    }
    if (forwardCommand && !(legacyForward || forwardSave) && (options.bind !== undefined || options.local !== undefined || options.socks !== undefined || options.remote !== undefined)) {
      throw usageError('--bind, --local, --socks and --remote are only valid with forward or forward save');
    }
    if (options.name !== undefined && command !== 'login') throw usageError('--name is only valid with login');
    if (options.name !== undefined && options.token !== undefined) throw usageError('--name cannot be used with --token');
    let loginName;
    if (options.name !== undefined) {
      loginName = options.name.trim();
      if (!loginName || loginName.length > 80 || /[\u0000-\u001f\u007f]/.test(loginName)) {
        throw usageError('--name must be 1..80 characters without control characters');
      }
    }
    if (options.host !== undefined && !gitSsh && !(command === 'folder-exports' && args[0] === 'list')) throw usageError('--host is only valid with git-ssh or folder-exports list');
    const runbookCommand = command === 'runbook';
    const scheduledCommand = command === 'scheduled';
    const historyCommand = command === 'history';
    const recordCommand = command === 'record';
    const snippetsCommand = command === 'snippets';
    const keychainCommand = command === 'keychain';
    const recordingsCommand = command === 'recordings';
    const healthCommand = command === 'health';
    const forwardRulesCommand = command === 'forward-rules';
    const alertChannelsCommand = command === 'alert-channels';
    const folderExportsCommand = command === 'folder-exports';
    const folderExportDownload = folderExportsCommand && args[0] === 'download';
    const folderExportsList = folderExportsCommand && args[0] === 'list';
    const processesCommand = command === 'processes';
    const logsCommand = command === 'logs';
    const observabilityQueryCommand = alertChannelsCommand || (folderExportsCommand && !folderExportDownload);
    const readonlyQueryCommand = snippetsCommand || keychainCommand || recordingsCommand || healthCommand || forwardRulesCommand;
    if (options.watch !== undefined && !processesCommand) throw usageError('--watch is only valid with processes');
    if ((options.lines !== undefined || options.follow !== undefined || options.source !== undefined || options.path !== undefined)
      && !logsCommand) {
      throw usageError('--lines, --follow, --source and --path are only valid with logs');
    }
    const runbookOnlyOptions = ['hosts', 'param', 'command', 'file', 'concurrency', 'task-timeout', 'confirm-dangerous'];
    if (!runbookCommand && runbookOnlyOptions.some(key => options[key] !== undefined)) {
      throw usageError('--hosts, --param, --command, --file, --concurrency, --task-timeout and --confirm-dangerous are only valid with runbook');
    }
    if (options.limit !== undefined && !(historyCommand && args[0] === 'list') && !(recordingsCommand && args[0] === 'list')) {
      throw usageError('--limit is only valid with history list or recordings list');
    }
    if (options.range !== undefined && !healthCommand) throw usageError('--range is only valid with health');
    if ((options.enable !== undefined || options.disable !== undefined) && !(scheduledCommand && args[0] === 'toggle')) {
      throw usageError('--enable and --disable are only valid with scheduled toggle');
    }
    if (options.enable !== undefined && options.disable !== undefined) throw usageError('Use either --enable or --disable, not both');
    if ((scheduledCommand || historyCommand) && options.force) throw usageError('--force is not valid with scheduled or history');
    if (recordCommand && options.force) throw usageError('--force is not valid with record');
    if (readonlyQueryCommand && options.force) throw usageError('--force is not valid with read-only query commands');
    if (observabilityQueryCommand && options.force) throw usageError('--force is not valid with read-only query commands');
    if ((processesCommand || logsCommand) && options.force) throw usageError('--force is not valid with processes or logs');
    if (options.output !== undefined && !recordCommand) throw usageError('-o/--output is only valid with record export');
    if (runbookCommand && options.agent) throw usageError('--agent is not supported with runbook');
    if (gitSsh && options.json) throw usageError('--json is not valid with git-ssh; Git transport writes raw binary output');
    if (gitSsh && options.force) throw usageError('--force is not valid with git-ssh');
    if (options['dry-run'] && command !== 'import') throw usageError('--dry-run is only valid with import');
    if (options['on-conflict'] !== undefined && command !== 'import') throw usageError('--on-conflict is only valid with import');
    const onConflict = options['on-conflict'] ?? 'create';
    if (!IMPORT_CONFLICT_STRATEGIES.includes(onConflict)) throw usageError('--on-conflict must be create, skip, overwrite or rename');
    if ((options.stdin || options['stdin-file'] !== undefined) && command !== 'exec') throw usageError('--stdin and --stdin-file are only valid with exec');
    if (options.stdin && options['stdin-file'] !== undefined) throw usageError('Use either --stdin or --stdin-file, not both');
    const execLike = command === 'exec' || gitSsh;
    if (options['max-output'] !== undefined && !(execLike || runbookCommand)) throw usageError('--max-output is only valid with exec, git-ssh or runbook');
    if (options['max-stdin'] !== undefined && !(gitSsh || (command === 'exec' && (options.stdin || options['stdin-file'] !== undefined)))) throw usageError('--max-stdin requires --stdin, --stdin-file or git-ssh');
    if (options.env !== undefined && command !== 'exec') throw usageError('--env is only valid with exec');
    if (options.record && command !== 'connect' && command !== 'exec') throw usageError('--record is only valid with connect or exec');
    const fileTransfer = command === 'get' || command === 'put';
    const recursive = options.recursive === true;
    if (recursive && !fileTransfer) throw usageError('--recursive is only valid with get/put');
    if (options.retries !== undefined && !fileTransfer) throw usageError('--retries is only valid with get/put');
    if ((options['preserve-mtime'] !== undefined || options['no-preserve-mtime'] !== undefined) && !fileTransfer) {
      throw usageError('--preserve-mtime and --no-preserve-mtime are only valid with get/put');
    }
    if (options['preserve-mtime'] !== undefined && options['no-preserve-mtime'] !== undefined) {
      throw usageError('Use either --preserve-mtime or --no-preserve-mtime, not both');
    }
    const preserveMtime = options['no-preserve-mtime'] !== true;
    let chownUid;
    let chownGid;
    if (command === 'chown') {
      const parseId = (value, label, required) => {
        if (value === undefined && !required) return undefined;
        if (typeof value !== 'string' || !/^\d{1,10}$/.test(value) || Number(value) > 0xffffffff) {
          throw usageError(`${label} must be a non-negative integer <= 4294967295`);
        }
        return Number(value);
      };
      chownUid = parseId(args[2], 'uid', true);
      chownGid = parseId(args[3], 'gid', false);
    }
    const stdoutDownload = command === 'get' && args[2] === '-';
    if (stdoutDownload && options.json) throw usageError('--json cannot be used when get writes to stdout; omit --json or use a local file');
    if (stdoutDownload && options.force) throw usageError('--force is not valid when get writes to stdout');
    if (stdoutDownload && recursive) throw usageError('--recursive cannot be used when get writes to stdout');
    const folderExportStdout = folderExportDownload && args[2] === '-';
    if (folderExportStdout && options.json) throw usageError('--json cannot be used when folder-exports download writes to stdout');
    if (folderExportStdout && options.force) throw usageError('--force is not valid when folder-exports download writes to stdout');
    if ((options['agent-socket'] !== undefined || options['agent-key'] !== undefined) && !options.agent) throw usageError('--agent-socket and --agent-key require --agent');
    if (options.agent && ['login', 'logout', 'status', 'hosts', 'audit', 'export', 'import', 'scheduled', 'history', 'record', 'snippets', 'keychain', 'recordings', 'health', 'forward-rules', 'alert-channels', 'folder-exports'].includes(command)) throw usageError('--agent is only valid for host connection commands');
    if (options['passphrase-file'] !== undefined && !['export', 'import'].includes(command)) throw usageError('--passphrase-file is only valid with export or import');
    const longLived = fileTransfer || folderExportDownload;
    const maxTimeout = longLived ? 86_400 : 600;
    options.timeout = Number(options.timeout ?? (command === 'exec' ? 60 : runbookCommand ? RUNBOOK_DEFAULT_TIMEOUT_SECONDS : longLived ? 21_600 : 600));
    options['max-output'] = Number(options['max-output'] ?? (runbookCommand ? RUNBOOK_DEFAULT_OUTPUT_BYTES : gitSsh ? EXEC_MAX_OUTPUT_BYTES : EXEC_DEFAULT_OUTPUT_BYTES));
    options['max-stdin'] = Number(options['max-stdin'] ?? (gitSsh ? EXEC_MAX_STDIN_BYTES : EXEC_DEFAULT_STDIN_BYTES));
    options.env = parseEnvOptions(options.env);
    options.retries = Number(options.retries ?? 3);
    if (!Number.isInteger(options.timeout) || options.timeout < 1 || options.timeout > maxTimeout) throw usageError(`--timeout must be 1..${maxTimeout} seconds`);
    const maxOutputLimit = runbookCommand ? RUNBOOK_MAX_OUTPUT_BYTES : EXEC_MAX_OUTPUT_BYTES;
    if (!Number.isInteger(options['max-output']) || options['max-output'] < 1 || options['max-output'] > maxOutputLimit) throw usageError(`--max-output must be 1..${maxOutputLimit} bytes`);
    if (!Number.isInteger(options['max-stdin']) || options['max-stdin'] < 1 || options['max-stdin'] > EXEC_MAX_STDIN_BYTES) throw usageError(`--max-stdin must be 1..${EXEC_MAX_STDIN_BYTES} bytes`);
    if (!Number.isInteger(options.retries) || options.retries < 0 || options.retries > 10) throw usageError('--retries must be 0..10');
    for (const key of ['fingerprint', 'jump-fingerprint']) {
      if (options[key] && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(options[key])) throw usageError(`Invalid ${key}`);
    }
    let gitHost, gitCommand, forwardConfig, forwardName, savedForwardHost, runbookRequest, scheduledRequest, historyRequest, recordRequest, readonlyQuery, observabilityQuery;
    if (runbookCommand) {
      let selector;
      if (args.length === 1) {
        selector = args[0].trim();
        if (!selector || selector.length > 255 || /[\u0000-\u001f\u007f]/.test(selector)) {
          throw usageError('Runbook selector must be 1..255 characters without control characters');
        }
      }
      // --file 与名称/--command 互斥：先拒绝组合再读文件，避免无谓的本地读取。
      if (options.file !== undefined && (selector !== undefined || options.command !== undefined)) {
        throw usageError('Use either a runbook name/id, --command or --file, not both');
      }
      // 先完成全部参数校验，再读取本地文件，保证参数错误优先于文件读取错误。
      const runbookInput = {
        selector,
        command: options.command,
        hosts: parseRunbookHosts(options.hosts),
        params: parseRunbookParams(options.param),
        concurrency: parseRunbookInteger(options.concurrency, '--concurrency', 1, RUNBOOK_MAX_CONCURRENCY, RUNBOOK_DEFAULT_CONCURRENCY),
        timeoutSeconds: options.timeout,
        taskTimeoutSeconds: parseRunbookInteger(options['task-timeout'], '--task-timeout', 1, RUNBOOK_MAX_TASK_TIMEOUT_SECONDS, RUNBOOK_DEFAULT_TASK_TIMEOUT_SECONDS),
        maxOutputBytes: options['max-output'],
        confirmDangerous: options['confirm-dangerous'] === true,
      };
      runbookRequest = buildRunbookRequest({
        ...runbookInput,
        runbook: options.file === undefined ? undefined : await readRunbookFile(options.file),
      });
    }
    if (scheduledCommand) {
      scheduledRequest = buildScheduledRequest(parseScheduledArgs(args), {
        enabled: options.enable !== undefined ? true : options.disable !== undefined ? false : undefined,
      });
    }
    if (historyCommand) historyRequest = buildHistoryRequest(parseHistoryArgs(args), { limit: options.limit });
    if (recordCommand) recordRequest = parseRecordArgs(args, { output: options.output });
    if (recordRequest?.output === '-' && options.json) throw usageError('--json cannot be used when record export writes to stdout');
    if (snippetsCommand) readonlyQuery = parseSnippetsArgs(args);
    else if (keychainCommand) readonlyQuery = parseKeychainArgs(args);
    else if (recordingsCommand) readonlyQuery = parseRecordingsArgs(args, { limit: options.limit });
    else if (healthCommand) readonlyQuery = parseHealthArgs(args, { range: options.range });
    else if (forwardRulesCommand) readonlyQuery = parseForwardRulesArgs(args);
    else if (alertChannelsCommand) observabilityQuery = parseAlertChannelsArgs(args);
    else if (folderExportsCommand) observabilityQuery = parseFolderExportsArgs(args, { host: options.host });
    else if (processesCommand) observabilityQuery = parseProcessesArgs(args);
    else if (logsCommand) {
      observabilityQuery = parseLogsArgs(args, {
        lines: options.lines, follow: options.follow === true, source: options.source, path: options.path,
      });
    }
    if (gitSsh) {
      if (options.host !== undefined) {
        gitHost = options.host.trim();
        if (!gitHost) throw usageError('--host requires a host ID or name');
      } else gitHost = gitHostSelector(args[0]);
      gitCommand = validateGitRemoteCommand(args[1]);
    }
    if (legacyForward || forwardSave) forwardConfig = parseForwardConfig(options);
    if (forwardSave) {
      forwardName = validateForwardProfileName(args[1]);
      savedForwardHost = args[2].trim();
      if (!savedForwardHost || savedForwardHost.length > 255 || /[\s\u0000-\u001f\u007f]/.test(savedForwardHost)) throw usageError('Host must be a non-empty host ID or name');
    } else if (forwardRun || forwardCheck || forwardRemove) {
      forwardName = validateForwardProfileName(args[1]);
    }
    const config = await loadConfig();
    if (command === 'logout') {
      await saveConfig({ knownHosts: {} });
      await clearAccessTokenCache();
      await clearDnsCache();
      process.stdout.write(`${JSON.stringify({ ok: true, message: 'CLI settings removed. cloudflared shared token cache is unchanged.' })}\n`);
    } else if (command === 'completions') {
      process.stdout.write(completionsScript(args[0]));
    } else if (forwardSave) {
      const profile = { host: savedForwardHost, bind: forwardConfig.bind, listeners: forwardConfig.listeners, savedAt: new Date().toISOString() };
      const forwards = { ...configForwards(config), [forwardName]: profile };
      await saveConfig({ ...config, forwards });
      process.stdout.write(`${JSON.stringify({ ok: true, name: forwardName, ...profile })}\n`);
    } else if (forwardList) {
      const rawForwards = configForwards(config);
      const forwards = Object.keys(rawForwards).sort().map(name => parseSavedForwardProfile(name, rawForwards[name]));
      process.stdout.write(`${JSON.stringify({ forwards })}\n`);
    } else if (forwardRemove) {
      const rawForwards = { ...configForwards(config) };
      if (!Object.hasOwn(rawForwards, forwardName)) throw usageError(`Forward profile not found: ${forwardName}`);
      delete rawForwards[forwardName];
      await saveConfig({ ...config, forwards: rawForwards });
      process.stdout.write(`${JSON.stringify({ ok: true, name: forwardName })}\n`);
    } else {
      let forwardProfile;
      if (forwardRun || forwardCheck) {
        forwardProfile = parseSavedForwardProfile(forwardName, configForwards(config)[forwardName]);
        forwardConfig = { bind: forwardProfile.bind, listeners: forwardProfile.listeners };
      }
      const origin = siteOrigin(options.url || config.origin || (() => { throw cliError('auth', 'Run edgessh login --url https://ssh.example.com first'); })());
      // 手动执行定时任务在调度 DO 内同步跑完整批量执行，时限与 runbook 一致放宽 5 秒。
      const longRunning = command === 'runbook' || (scheduledCommand && scheduledRequest.sub === 'run');
      timer = setTimeout(() => controller.abort(new Error('CLI operation timed out')), (longRunning ? options.timeout + 5 : options.timeout) * 1000);
      const timing = timingEnabled(options) ? new CliTiming() : null;
      timing?.begin('auth discover');
      if (command === 'login') {
        const { authProvider } = await health(origin, controller.signal);
        if (loginName !== undefined && authProvider !== 'github') throw usageError('--name is only valid with GitHub login');
        const token = authProvider === 'github'
          ? (options.token || await githubBrowserLogin(origin, controller.signal, options.timeout * 1000, loginName))
          : await cloudflared(['login', origin], options.timeout * 1000, controller.signal);
        client = new Client(origin, token, controller.signal, authProvider === 'github' ? 'bearer' : 'access');
        const identity = await client.request('/api/auth/me');
        if (authProvider === 'github') {
          if (identity.provider !== 'github') throw cliError('auth', 'Expected GitHub login mode');
          await saveToken(origin, token, updateAuthCache({ ...config, origin }, origin, authProvider));
        } else {
          if (identity.provider !== 'cloudflare') throw cliError('auth', 'This CLI version requires AUTH_PROVIDER=cloudflare');
          await saveConfig(updateAuthCache({ ...config, origin }, origin, authProvider));
        }
        await clearAccessTokenCache(origin);
        process.stdout.write(`${JSON.stringify({ origin, ...identity })}\n`);
      } else {
        const session = await openAuthSession(origin, controller.signal, { config, forceProbe: options.url !== undefined });
        const daemon = await DaemonClient.ensure(process.env, { cliVersion: await daemonCliVersion(), noDaemon: options['no-daemon'] === true });
        client = new Client(origin, session.auth.token, controller.signal, session.auth.mode, { refreshAuth: session.refreshAuth, daemon });
        timing?.end('auth discover');
        if (readonlyQueryCommand) {
          timing?.begin('query');
          let outcome;
          try {
            outcome = await executeReadonlyQuery(command, readonlyQuery, client);
          } finally {
            timing?.end('query');
            timing?.flush();
          }
          process.stdout.write(json ? `${JSON.stringify(outcome.value)}\n` : outcome.text);
        } else if (observabilityQueryCommand) {
          timing?.begin('query');
          let outcome;
          try {
            outcome = await executeObservabilityQuery(command, observabilityQuery, client);
          } finally {
            timing?.end('query');
            timing?.flush();
          }
          process.stdout.write(json ? `${JSON.stringify(outcome.value)}\n` : outcome.text);
        } else if (folderExportDownload) {
          timing?.begin('download');
          let result;
          try {
            result = await downloadFolderExport(client, observabilityQuery, {
              force: options.force === true,
              timeoutMs: options.timeout * 1000,
              stdout: process.stdout,
            });
          } finally {
            timing?.end('download');
            timing?.flush();
          }
          if (observabilityQuery.local !== '-') {
            process.stdout.write(`${JSON.stringify({
              ok: true, id: observabilityQuery.id, file: result.path, bytes: result.size,
              filename: result.filename, contentType: result.contentType,
            })}\n`);
          }
        } else if (command === 'runbook') {
          const result = await client.request('/api/batch/exec', runbookRequest, (options.timeout + 5) * 1000);
          process.stdout.write(`${JSON.stringify(result)}\n`);
          if (runbookBatchFailed(result)) {
            process.stderr.write('edgessh: [remote] Runbook finished with one or more failed commands\n');
            process.exitCode ||= exitCodeForKind('remote');
          }
        } else if (command === 'scheduled') {
          const result = await client.request(
            scheduledRequest.path, scheduledRequest.body,
            scheduledRequest.sub === 'run' ? (options.timeout + 5) * 1000 : undefined,
          );
          process.stdout.write(`${JSON.stringify(result)}\n`);
          if (scheduledRequest.sub === 'run' && scheduledRunFailed(result)) {
            const message = `Scheduled run finished with status ${typeof result?.status === 'string' ? result.status : 'unknown'}`;
            if (json) process.stderr.write(`${JSON.stringify({ error: message, kind: 'remote' })}\n`);
            else process.stderr.write(`edgessh: [remote] ${message}\n`);
            process.exitCode ||= exitCodeForKind('remote');
          }
        } else if (command === 'history') {
          const result = await client.request(historyRequest.path, historyRequest.body);
          process.stdout.write(`${JSON.stringify(result)}\n`);
        } else if (recordCommand) {
          const { filename, buffer, contentType } = await client.download(recordRequest.path, options.timeout * 1000);
          if (recordRequest.output === '-') {
            process.stdout.write(buffer);
          } else {
            await writeFile(recordRequest.output, buffer, { mode: 0o600 });
            process.stdout.write(`${JSON.stringify({ ok: true, file: recordRequest.output, bytes: buffer.length, filename, contentType })}\n`);
          }
        } else if (command === 'status') {
          const identity = await client.request('/api/auth/me');
          process.stdout.write(`${JSON.stringify({ origin, ...identity })}\n`);
        } else if (command === 'audit') {
          const result = await client.request('/api/audit/verify');
          process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatAuditVerify(result));
          if (!result.valid || result.needsAttention === true) {
            const details = [];
            if (typeof result.reason === 'string' && result.reason) details.push(result.reason);
            const legacy = typeof result.legacy === 'number' ? result.legacy : 0;
            if (legacy > 0 && !details.some((part) => part.includes('legacy'))) details.push(`legacy_rows:${legacy}`);
            const tampered = Array.isArray(result.tampered) ? result.tampered.length : 0;
            if (tampered > 0 && !details.some((part) => part.includes('tampered'))) details.push(`tampered:${tampered}`);
            const archiveErrors = Array.isArray(result.archiveErrors) ? result.archiveErrors.length : 0;
            if (archiveErrors > 0 && !details.some((part) => part.includes('archive'))) {
              details.push(`archive_errors:${archiveErrors}`);
            }
            const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
            process.stderr.write(`edgessh: [remote] Audit chain verification failed${suffix}\n`);
            process.exitCode ||= 4;
          }
        } else if (command === 'hosts') {
          const { hosts } = await client.request('/api/hosts');
          process.stdout.write(`${JSON.stringify({ hosts: hosts.map(sanitizeHostListEntry) })}\n`);
        } else if (command === 'export' || command === 'import') {
          const passphrase = await resolveBackupPassphrase({ passphraseFile: options['passphrase-file'] });
          const summary = command === 'export'
            ? await createBackup(client, args[0], passphrase, { force: options.force === true })
            : await restoreBackup(client, args[0], passphrase, { dryRun: options['dry-run'] === true, onConflict });
          process.stdout.write(`${JSON.stringify(summary)}\n`);
          if (command === 'import' && summary.failed > 0) {
            const failedResults = summary.results.filter(result => result.action === 'failed');
            const kind = failedResults.some(result => result.errorKind === 'auth') ? 'auth' : 'remote';
            process.stderr.write(`edgessh: [${kind}] Import finished with ${summary.failed} failed item(s); see results for details\n`);
            process.exitCode ||= exitCodeForKind(kind);
          }
        } else if (forwardExport) {
          const { rules } = await client.request('/api/forward-rules');
          const { hosts } = await client.request('/api/hosts');
          const hostNames = new Map(hosts.map(host => [host.id, host.name]));
          const entries = rules.map(rule => validateForwardRuleEntry({
            ...rule,
            ...(typeof rule.hostId === 'string' ? { host: hostNames.get(rule.hostId) ?? rule.hostId } : {}),
          }));
          const bundle = serializeForwardRulesBundle(entries);
          if (args[1] === '-') process.stdout.write(bundle);
          else {
            await writeFile(args[1], bundle, { mode: 0o600 });
            process.stdout.write(`${JSON.stringify({ ok: true, exported: entries.length, file: args[1] })}\n`);
          }
        } else if (forwardImport) {
          const bundle = parseForwardRulesBundle(await readForwardRulesInput(args[1]));
          const result = await client.request('/api/forward-rules/import', {
            rules: bundle.rules.map(({ name, hostId, port, mode }) => ({ name, hostId, port, mode })),
          });
          process.stdout.write(`${JSON.stringify(result)}\n`);
          const failed = result.results.filter(item => !item.ok).length;
          if (failed > 0) {
            process.stderr.write(`edgessh: [remote] Forward rule import finished with ${failed} failed item(s)\n`);
            process.exitCode ||= exitCodeForKind('remote');
          }
        } else if (forwardCheck) {
          const checks = [];
          try {
            const checkedHost = await hostByName(client, forwardProfile.host);
            checks.push({ name: 'host', ok: true, detail: `${checkedHost.name} (${checkedHost.id})` });
          } catch (error) {
            if (!error || error.kind !== 'usage') throw error;
            checks.push({ name: 'host', ok: false, error: error.message });
          }
          checks.push(...await checkForwardPorts(forwardConfig));
          const ok = checks.every(check => check.ok);
          process.stdout.write(`${JSON.stringify({
            ok, name: forwardName, host: forwardProfile.host, bind: forwardConfig.bind, listeners: forwardConfig.listeners, checks,
          })}\n`);
          if (!ok) {
            process.stderr.write(`edgessh: [remote] Forward health check failed for ${forwardName}\n`);
            process.exitCode ||= 4;
          }
        } else {
          const hostSelector = gitSsh ? gitHost : forwardProfile ? forwardProfile.host : args[0];
          if (command === 'connect' && (!process.stdin.isTTY || !process.stdout.isTTY || options.json)) throw usageError('connect requires an interactive terminal; agents should use exec');
          if (options.agent) {
            try { agentIdentity = await openAgentIdentity({ agentSocket: options['agent-socket'], agentKey: options['agent-key'] }); }
            catch (error) { throw withErrorKind(error, 'auth'); }
          }
          if (processesCommand) {
            await runProcessSnapshot(observabilityQuery, client, {
              options, agentIdentity, timing, signal: controller.signal, json, stdout: process.stdout,
            });
          } else if (logsCommand) {
            await runProcessLogs(observabilityQuery, client, {
              options, agentIdentity, timing, signal: controller.signal, json, stdout: process.stdout,
            });
          } else if (command === 'get' || command === 'put') {
            const openChannel = async () => {
              const main = await connect(client, hostSelector, options, 'sftp', undefined, agentIdentity, timing);
              try {
                const channel = await sftp(client, main);
                let closed = false;
                const closeSftp = channel.close.bind(channel);
                const closeMain = main.close.bind(main);
                return {
                  channel,
                  close() {
                    if (closed) return;
                    closed = true;
                    try { closeSftp(); } catch { /* already closed */ }
                    try { closeMain(); } catch { /* already closed */ }
                  },
                };
              } catch (error) {
                try { main.close(); } catch { /* already closed */ }
                throw error;
              }
            };
            const transferOptions = {
              retries: options.retries,
              preserveMtime,
              signal: controller.signal,
              onRetry: (attempt, retries, error) => {
                if (!json) process.stderr.write(`edgessh: transfer interrupted (${error.message}); reconnecting ${attempt}/${retries}\n`);
              },
            };
            const force = options.force || false;
            let result;
            if (recursive) {
              const recursiveOptions = {
                ...transferOptions,
                onProgress: json ? undefined : (done, total, relativePath) => {
                  process.stderr.write(`edgessh: transferred ${done}/${total} ${relativePath}\n`);
                },
              };
              try {
                result = command === 'get'
                  ? await downloadRecursive(openChannel, args[1], args[2], force, recursiveOptions)
                  : await uploadRecursive(openChannel, args[1], args[2], force, recursiveOptions);
              } catch (error) {
                if (error?.recursiveSummary) process.stdout.write(`${JSON.stringify(error.recursiveSummary)}\n`);
                throw error;
              }
            } else {
              result = command === 'get'
                ? (stdoutDownload
                  ? await downloadToStdoutResumable(openChannel, args[1], transferOptions)
                  : await downloadResumable(openChannel, args[1], args[2], force, transferOptions))
                : await uploadResumable(openChannel, args[1], args[2], force, transferOptions);
            }
            if (!stdoutDownload) process.stdout.write(`${JSON.stringify(result)}\n`);
          } else {
            const execLikeHere = command === 'exec' || gitSsh;
            const connectionOptions = gitSsh ? { ...options, stdin: true } : options;
            const execCommand = command === 'exec' ? args[1] : gitSsh ? gitCommand : undefined;
            const mode = execLikeHere ? 'exec' : command === 'connect' ? undefined : command === 'forward' ? 'forward' : 'sftp';
            const main = await connect(client, hostSelector, connectionOptions, mode, execCommand, agentIdentity, timing);
            const host = main.host;
            if (execLikeHere) {
              if (jsonStream) process.stdout.write(`${JSON.stringify({ type: 'start', host: host.name, hostId: host.id, command: execCommand })}\n`);
              const code = await execute(main, connectionOptions);
              process.exitCode ||= code;
            }
            else if (command === 'connect') { const code = await terminal(main); process.exitCode ||= code; }
            else if (forwardCommand) {
              await forward(main, forwardConfig, { signal: controller.signal, stderr: process.stderr, label: host.name });
            }
            else {
              const channel = await sftp(client, main);
              if (command === 'chown') {
                channel.send({
                  type: 'sftp_chown', requestId: 'cli', path: args[1], uid: chownUid,
                  ...(chownGid === undefined ? {} : { gid: chownGid }),
                });
                const result = await channel.until('sftp_chown_result');
                process.stdout.write(`${JSON.stringify(result)}\n`);
              } else {
                const action = { ls: 'list', mkdir: 'mkdir', rm: 'delete', rmdir: 'rmdir', mv: 'rename' }[command];
                channel.send({ type: `sftp_${action}`, requestId: 'cli', ...(command === 'mv' ? { oldPath: args[1], newPath: args[2] } : { path: args[1] || '.' }) });
                const result = await channel.until(`sftp_${action}_result`);
                process.stdout.write(`${JSON.stringify(result)}\n`);
              }
            }
          }
        }
      }
    }
  }
} catch (error) {
  const kind = commandErrorKind(error, command);
  const message = error instanceof Error ? error.message : String(error);
  if (jsonStream) process.stdout.write(`${JSON.stringify({ type: 'error', error: message, kind })}\n`);
  else if (json) process.stderr.write(`${JSON.stringify({ error: message, kind })}\n`);
  else process.stderr.write(`edgessh: [${kind}] ${message}\n`);
  process.exitCode ||= exitCodeForKind(kind);
} finally { clearTimeout(timer); try { agentIdentity?.client.close(); } catch { /* best-effort close */ } client?.close(); }
