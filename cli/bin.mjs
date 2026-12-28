#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { authFor, cloudflared, githubBrowserLogin, health, loadConfig, saveConfig, saveToken, siteOrigin } from './lib/config.mjs';
import { Client } from './lib/client.mjs';
import { connect, execute, gitHostSelector, hostByName, sftp, terminal, validateGitRemoteCommand, EXEC_DEFAULT_OUTPUT_BYTES, EXEC_DEFAULT_STDIN_BYTES, EXEC_MAX_OUTPUT_BYTES, EXEC_MAX_STDIN_BYTES } from './lib/operations.mjs';
import { downloadResumable, downloadToStdoutResumable, uploadResumable } from './lib/transfer.mjs';
import { openAgentIdentity } from './lib/agent.mjs';
import { forward, parseForwardConfig } from './lib/forward.mjs';
import { createBackup, resolveBackupPassphrase, restoreBackup } from './lib/backup.mjs';
import { cliError, commandErrorKind, exitCodeForKind, usageError, withErrorKind } from './lib/errors.mjs';

const help = `EdgeSSH CLI — Node.js >=22.12 (cloudflared required for Cloudflare Access mode)

  edgessh login --url https://ssh.example.com [--name <label>]  Open browser login and save site
  edgessh status                             Show authenticated workspace
  edgessh logout                             Forget local CLI configuration
  edgessh hosts                              List hosts (JSON, no credentials)
  edgessh export <file>                      Encrypted backup of hosts, credentials and keychain
  edgessh import <file> [--dry-run]          Restore hosts/keychain from encrypted backup
  edgessh exec <host> -- '<command>'          Run once, preserve SSH exit code (stdin EOF by default)
  edgessh git-ssh --host <host>              Git SSH transport adapter over bounded streaming exec
  edgessh forward <host> --local 8080:127.0.0.1:80 [--socks 1080]  Local loopback TCP/SOCKS5 forwarding (Ctrl+C exits)
  edgessh connect <host>                     Interactive terminal (Ctrl+] exits)
  edgessh ls <host> [path]                    List remote directory
  edgessh get <host> <remote> <local>         Download file (2 GiB max; '-' writes raw bytes to stdout)
  edgessh put <host> <local> <remote>         Upload file (2 GiB max)
  edgessh mkdir <host> <path>                 Create directory
  edgessh rm <host> <path>                    Remove file
  edgessh rmdir <host> <path>                 Remove empty directory
  edgessh mv <host> <old> <new>               Rename remote path

Host: exact ID or unique name. Mesh and multi-hop ProxyJump hosts are supported.
Options:
  --json                   Exec: one JSON object with stdout/stderr/exitCode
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
  --dry-run                import: validate backup without creating hosts/keys
  --retries <n>            get/put: retry interrupted transfers up to n times (default 3, 0..10)
  --token <token>          GitHub mode: use an existing CLI token (non-interactive)
  --name <label>           GitHub login: name the issued CLI token (1-80 chars, default "CLI 登录")
  --passphrase-file <file> export/import: read backup passphrase from file (or EDGESSH_BACKUP_PASSPHRASE env; 12+ bytes)
  --agent                  Authenticate with the local SSH agent (private key stays local)
  --agent-socket <path>    SSH agent socket (default $SSH_AUTH_SOCK / Windows OpenSSH agent pipe)
  --agent-key <selector>   Agent key by SHA256 fingerprint, comment, or base64 public key (when multiple)
  --url <origin>           Override saved site (credentials remain origin-bound)
  --host <host>            git-ssh: saved EdgeSSH host ID/name (default: Git remote hostname without user@)
  --bind <address>         forward: loopback listener address 127.0.0.1|::1|localhost (default 127.0.0.1)
  --local <port:host:port> forward: local TCP listener to remote target (repeatable; IPv6 host in brackets; port 0 = ephemeral)
  --socks <port>           forward: loopback SOCKS5 listener (CONNECT only; repeatable; port 0 = ephemeral)

No daemon or polling. Remote commands are not retried; get/put transfers reconnect and resume automatically.
git-ssh is meant for GIT_SSH_COMMAND or core.sshCommand with GIT_SSH_VARIANT=simple (or git config ssh.variant simple):
  GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' git clone git@github.com:org/repo.git
Git's remote host/user/port are ignored; only git-upload-pack and git-receive-pack run over raw binary exec.
Its default exec limit is 64 MiB input and 64 MiB combined stdout+stderr output, with a 600 second timeout; no automatic retry or Git LFS authentication.
forward listens only on loopback (never exposes a LAN port), reuses one SSH forward session for up to 24 concurrent
local connections with 256 KiB per-direction flow-control windows, and exits with Ctrl+C or --timeout (max 600s).
It supports TCP local forwards and SOCKS5 CONNECT only; UDP, binding remote ports (-R) and background operation are not supported.
get/put copy one regular file: new targets use source mode bits minus the receiver umask, overwrites keep existing target
permissions, and timestamps are not preserved. Directories/special files and remote symlink overwrite targets are rejected.
--passphrase-file and EDGESSH_BACKUP_PASSPHRASE supply the client-side encryption passphrase for
export/import (never sent to the server). Backups contain decrypted host credentials and keychain
private keys encrypted locally with scrypt + AES-256-GCM; keep the file and passphrase separate.
Import is non-transactional and creates new hosts/keys; use --dry-run to validate without writing.
--agent uses your local SSH agent for public-key authentication; the private key never leaves this machine.
ProxyJump hops keep using their saved credentials while the target host can use --agent. Pass --agent-key when the agent has multiple identities.
logout forgets CLI settings; cloudflared's shared token cache is separate.
CLI errors: exit 2 usage, 3 auth, 4 remote, 5 transfer (stderr has [kind]); --json adds {"error","kind"}. exec preserves remote 0..255.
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

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { process.exitCode = signal === 'SIGINT' ? 130 : 143; controller.abort(new Error('Interrupted')); });
let client, timer, agentIdentity = null, command;
let json = false;
try {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      url: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      timeout: { type: 'string' }, 'max-output': { type: 'string' }, 'max-stdin': { type: 'string' }, stdin: { type: 'boolean' }, 'stdin-file': { type: 'string' }, env: { type: 'string', multiple: true }, fingerprint: { type: 'string' },
      'jump-fingerprint': { type: 'string' }, token: { type: 'string' }, name: { type: 'string' },
      agent: { type: 'boolean' }, 'agent-socket': { type: 'string' }, 'agent-key': { type: 'string' },
      bind: { type: 'string' }, local: { type: 'string', multiple: true }, socks: { type: 'string', multiple: true },
      'passphrase-file': { type: 'string' }, host: { type: 'string' },
      'accept-new': { type: 'boolean' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      retries: { type: 'string' },
    } });
  } catch (error) { throw withErrorKind(error, 'usage'); }
  const options = parsed.values;
  json = options.json || false;
  const [parsedCommand, ...args] = parsed.positionals;
  command = parsedCommand;
  if (!command || options.help || command === 'help') { process.stdout.write(help); }
  else {
    const arity = { login: [0, 0], logout: [0, 0], status: [0, 0], hosts: [0, 0], export: [1, 1], import: [1, 1], exec: [2, 2], 'git-ssh': [2, 2], forward: [1, 1], connect: [1, 1], ls: [1, 2], get: [3, 3], put: [3, 3], mkdir: [2, 2], rm: [2, 2], rmdir: [2, 2], mv: [3, 3] }[command];
    if (!arity || args.length < arity[0] || args.length > arity[1]) throw usageError('Invalid command or arguments. Run edgessh --help');
    const gitSsh = command === 'git-ssh';
    const forwardCommand = command === 'forward';
    if (forwardCommand && options.json) throw usageError('--json is not valid with forward (it writes local addresses to stderr)');
    if (forwardCommand && options.force) throw usageError('--force is not valid with forward');
    if (!forwardCommand && (options.bind !== undefined || options.local !== undefined || options.socks !== undefined)) {
      throw usageError('--bind, --local and --socks are only valid with forward');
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
    if (options.host !== undefined && !gitSsh) throw usageError('--host is only valid with git-ssh');
    if (gitSsh && options.json) throw usageError('--json is not valid with git-ssh; Git transport writes raw binary output');
    if (gitSsh && options.force) throw usageError('--force is not valid with git-ssh');
    if (options['dry-run'] && command !== 'import') throw usageError('--dry-run is only valid with import');
    if ((options.stdin || options['stdin-file'] !== undefined) && command !== 'exec') throw usageError('--stdin and --stdin-file are only valid with exec');
    if (options.stdin && options['stdin-file'] !== undefined) throw usageError('Use either --stdin or --stdin-file, not both');
    const execLike = command === 'exec' || gitSsh;
    if (options['max-output'] !== undefined && !execLike) throw usageError('--max-output is only valid with exec or git-ssh');
    if (options['max-stdin'] !== undefined && !(gitSsh || (command === 'exec' && (options.stdin || options['stdin-file'] !== undefined)))) throw usageError('--max-stdin requires --stdin, --stdin-file or git-ssh');
    if (options.env !== undefined && command !== 'exec') throw usageError('--env is only valid with exec');
    const fileTransfer = command === 'get' || command === 'put';
    if (options.retries !== undefined && !fileTransfer) throw usageError('--retries is only valid with get/put');
    const stdoutDownload = command === 'get' && args[2] === '-';
    if (stdoutDownload && options.json) throw usageError('--json cannot be used when get writes to stdout; omit --json or use a local file');
    if (stdoutDownload && options.force) throw usageError('--force is not valid when get writes to stdout');
    if ((options['agent-socket'] !== undefined || options['agent-key'] !== undefined) && !options.agent) throw usageError('--agent-socket and --agent-key require --agent');
    if (options.agent && ['login', 'logout', 'status', 'hosts', 'export', 'import'].includes(command)) throw usageError('--agent is only valid for host connection commands');
    if (options['passphrase-file'] !== undefined && !['export', 'import'].includes(command)) throw usageError('--passphrase-file is only valid with export or import');
    const longLived = fileTransfer;
    const maxTimeout = longLived ? 86_400 : 600;
    options.timeout = Number(options.timeout ?? (command === 'exec' ? 60 : longLived ? 21_600 : 600));
    options['max-output'] = Number(options['max-output'] ?? (gitSsh ? EXEC_MAX_OUTPUT_BYTES : EXEC_DEFAULT_OUTPUT_BYTES));
    options['max-stdin'] = Number(options['max-stdin'] ?? (gitSsh ? EXEC_MAX_STDIN_BYTES : EXEC_DEFAULT_STDIN_BYTES));
    options.env = parseEnvOptions(options.env);
    options.retries = Number(options.retries ?? 3);
    if (!Number.isInteger(options.timeout) || options.timeout < 1 || options.timeout > maxTimeout) throw usageError(`--timeout must be 1..${maxTimeout} seconds`);
    if (!Number.isInteger(options['max-output']) || options['max-output'] < 1 || options['max-output'] > EXEC_MAX_OUTPUT_BYTES) throw usageError(`--max-output must be 1..${EXEC_MAX_OUTPUT_BYTES} bytes`);
    if (!Number.isInteger(options['max-stdin']) || options['max-stdin'] < 1 || options['max-stdin'] > EXEC_MAX_STDIN_BYTES) throw usageError(`--max-stdin must be 1..${EXEC_MAX_STDIN_BYTES} bytes`);
    if (!Number.isInteger(options.retries) || options.retries < 0 || options.retries > 10) throw usageError('--retries must be 0..10');
    for (const key of ['fingerprint', 'jump-fingerprint']) {
      if (options[key] && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(options[key])) throw usageError(`Invalid ${key}`);
    }
    let gitHost, gitCommand, forwardConfig;
    if (gitSsh) {
      if (options.host !== undefined) {
        gitHost = options.host.trim();
        if (!gitHost) throw usageError('--host requires a host ID or name');
      } else gitHost = gitHostSelector(args[0]);
      gitCommand = validateGitRemoteCommand(args[1]);
    }
    if (forwardCommand) forwardConfig = parseForwardConfig(options);
    const config = await loadConfig();
    if (command === 'logout') {
      await saveConfig({ knownHosts: {} });
      process.stdout.write(`${JSON.stringify({ ok: true, message: 'CLI settings removed. cloudflared shared token cache is unchanged.' })}\n`);
    } else {
      const origin = siteOrigin(options.url || config.origin || (() => { throw cliError('auth', 'Run edgessh login --url https://ssh.example.com first'); })());
      timer = setTimeout(() => controller.abort(new Error('CLI operation timed out')), options.timeout * 1000);
      const { authProvider } = await health(origin, controller.signal);
      if (command === 'login') {
        if (loginName !== undefined && authProvider !== 'github') throw usageError('--name is only valid with GitHub login');
        const token = authProvider === 'github'
          ? (options.token || await githubBrowserLogin(origin, controller.signal, options.timeout * 1000, loginName))
          : await cloudflared(['login', origin], options.timeout * 1000, controller.signal);
        client = new Client(origin, token, controller.signal, authProvider === 'github' ? 'bearer' : 'access');
        const identity = await client.request('/api/auth/me');
        if (authProvider === 'github') {
          if (identity.provider !== 'github') throw cliError('auth', 'Expected GitHub login mode');
          if (command === 'login') await saveConfig({ ...config, origin });
          await saveToken(origin, token);
        } else {
          if (identity.provider !== 'cloudflare') throw cliError('auth', 'This CLI version requires AUTH_PROVIDER=cloudflare');
          if (command === 'login') await saveConfig({ ...config, origin });
        }
        process.stdout.write(`${JSON.stringify({ origin, ...identity })}\n`);
      } else {
        const auth = await authFor(origin, controller.signal);
        client = new Client(origin, auth.token, controller.signal, auth.mode);
        if (command === 'status') {
          const identity = await client.request('/api/auth/me');
          process.stdout.write(`${JSON.stringify({ origin, ...identity })}\n`);
        } else if (command === 'hosts') {
          const { hosts } = await client.request('/api/hosts');
          process.stdout.write(`${JSON.stringify({ hosts: hosts.map(({ id, name, group, host, port, username, authMethod, hasCredential, fingerprint, jump }) => ({
            id, name, group, host, port, username, authMethod, hasCredential, fingerprint,
            ...(jump ? { jump } : {}),
          })) })}\n`);
        } else if (command === 'export' || command === 'import') {
          const passphrase = await resolveBackupPassphrase({ passphraseFile: options['passphrase-file'] });
          const summary = command === 'export'
            ? await createBackup(client, args[0], passphrase, { force: options.force === true })
            : await restoreBackup(client, args[0], passphrase, { dryRun: options['dry-run'] === true });
          process.stdout.write(`${JSON.stringify(summary)}\n`);
        } else {
          const host = await hostByName(client, gitSsh ? gitHost : args[0]);
          if (command === 'connect' && (!process.stdin.isTTY || !process.stdout.isTTY || options.json)) throw usageError('connect requires an interactive terminal; agents should use exec');
          if (options.agent) {
            try { agentIdentity = await openAgentIdentity({ agentSocket: options['agent-socket'], agentKey: options['agent-key'] }); }
            catch (error) { throw withErrorKind(error, 'auth'); }
          }
          if (command === 'get' || command === 'put') {
            const openChannel = async () => {
              const main = await connect(client, host, options, 'sftp', undefined, agentIdentity);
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
              signal: controller.signal,
              onRetry: (attempt, retries, error) => {
                if (!json) process.stderr.write(`edgessh: transfer interrupted (${error.message}); reconnecting ${attempt}/${retries}\n`);
              },
            };
            const force = options.force || false;
            const result = command === 'get'
              ? (stdoutDownload
                ? await downloadToStdoutResumable(openChannel, args[1], transferOptions)
                : await downloadResumable(openChannel, args[1], args[2], force, transferOptions))
              : await uploadResumable(openChannel, args[1], args[2], force, transferOptions);
            if (!stdoutDownload) process.stdout.write(`${JSON.stringify(result)}\n`);
          } else {
            const execLikeHere = command === 'exec' || gitSsh;
            const connectionOptions = gitSsh ? { ...options, stdin: true } : options;
            const execCommand = command === 'exec' ? args[1] : gitSsh ? gitCommand : undefined;
            const mode = execLikeHere ? 'exec' : command === 'connect' ? undefined : command === 'forward' ? 'forward' : 'sftp';
            const main = await connect(client, host, connectionOptions, mode, execCommand, agentIdentity);
            if (execLikeHere) { const code = await execute(main, connectionOptions); process.exitCode ||= code; }
            else if (command === 'connect') { const code = await terminal(main); process.exitCode ||= code; }
            else if (forwardCommand) {
              await forward(main, forwardConfig, { signal: controller.signal, stderr: process.stderr, label: host.name });
            }
            else {
              const channel = await sftp(client, main);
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
} catch (error) {
  const kind = commandErrorKind(error, command);
  const message = error instanceof Error ? error.message : String(error);
  if (json) process.stderr.write(`${JSON.stringify({ error: message, kind })}\n`);
  else process.stderr.write(`edgessh: [${kind}] ${message}\n`);
  process.exitCode ||= exitCodeForKind(kind);
} finally { clearTimeout(timer); try { agentIdentity?.client.close(); } catch { /* best-effort close */ } client?.close(); }
