#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { authFor, cloudflared, githubBrowserLogin, health, loadConfig, saveConfig, saveToken, siteOrigin } from './lib/config.mjs';
import { Client } from './lib/client.mjs';
import { compileFindNameFilter, connect, downloadDirectoryResumable, downloadResumable, execute, findRemoteEntries, hostByName, parseModeSpec, parseOwnershipSpec, readTextRemote, sftp, syncDirectoryResumable, terminal, uploadDirectoryResumable, uploadResumable } from './lib/operations.mjs';
import { parseLocalForwardSpec, parseRemoteForwardSpec, parseSocks5Port, runForwardCommand } from './lib/tunnel.mjs';
import { openAgentIdentity } from './lib/agent.mjs';
import { createBackup, resolveBackupPassphrase, restoreBackup } from './lib/backup.mjs';

const help = `EdgeSSH CLI — Node.js >=22.12 (cloudflared required for Cloudflare Access mode)

  edgessh login --url https://ssh.example.com  Open browser login and save site
  edgessh status                             Show authenticated workspace
  edgessh logout                             Forget local CLI configuration
  edgessh hosts                              List hosts (JSON, no credentials)
  edgessh export <file>                      Encrypted backup of hosts, credentials and keychain
  edgessh import <file> [--dry-run]          Restore hosts/keychain from encrypted backup
  edgessh exec <host> -- '<command>'          Run once, preserve SSH exit code
  edgessh connect <host>                     Interactive terminal (Ctrl+] exits)
  edgessh forward <host> -L <port>:<host>:<port>  Local TCP forwarding on 127.0.0.1 (repeatable)
  edgessh forward <host> -R [bind:]port:<localHost>:<localPort>  Remote forwarding via SSH server (repeatable)
  edgessh forward <host> --socks5 <port>     Local SOCKS5 proxy on 127.0.0.1
  edgessh ls <host> [path]                    List remote directory
  edgessh find <host> [path] [--name <glob>] [--type <kind>] [--max-depth <n>]  Search remote tree (read-only)
  edgessh get <host> <remote> <local>         Download file (64 MiB max) or directory with -r
  edgessh cat <host> <path>                   Print remote UTF-8 text file (2 MiB max; use get for larger or binary)
  edgessh put <host> <local> <remote>         Upload file (2 GiB max) or directory with -r
  edgessh sync <host> push <localDir> <remoteDir>  Mirror local dir to remote (changed files need --force)
  edgessh sync <host> pull <remoteDir> <localDir>  Mirror remote dir to local (changed files need --force)
  edgessh mkdir <host> <path> [-p]            Create directory (-p: create parents)
  edgessh rm <host> <path> [-r]              Remove file (-r: remove directory recursively)
  edgessh rmdir <host> <path>                 Remove empty directory
  edgessh mv <host> <old> <new>               Rename remote path
  edgessh stat <host> <path>                 Show file metadata (--follow dereferences symlinks)
  edgessh chmod <host> <mode> <path>         Change permissions (octal, e.g. 644 / 755)
  edgessh chown <host> <uid[:gid]> <path>    Change numeric owner/group IDs
  edgessh symlink <host> <target> <path>     Create a symbolic link at path
  edgessh readlink <host> <path>             Read symbolic link target
  edgessh df <host> [path]                   Show filesystem stats (OpenSSH statvfs extension)

Host: exact ID or unique name. Mesh and multi-hop ProxyJump hosts are supported.
Options:
  --json                   Exec: one JSON object with stdout/stderr/exitCode
  --timeout <seconds>      Lifetime including connection (exec:60, get/put/sync/find/forward:21600, others:600)
                          get/put/sync/find/forward allow 1..86400; other commands allow 1..600
  --max-output <bytes>     Exec output limit, default 1048576, max 16777216
  --fingerprint <SHA256:…> Verify a known target host fingerprint
  --jump-fingerprint <SHA256:…> Verify a known jump host fingerprint
  --accept-new             Explicitly trust and pin first-seen host keys
  --force                  Allow get/put overwrite; sync: overwrite destination files that differ; export: overwrite backup file
  --delete                 sync: delete destination files/directories absent from the source (destructive)
  --dry-run                sync: report the plan without writing or deleting; import: validate backup without creating hosts/keys
  --retries <n>            get/put/sync: retry interrupted transfers up to n times (default 3, 0..10)
  --recursive, -r          rm: delete directory recursively; get/put: transfer directory recursively; chmod/chown: apply to tree
  --parents, -p            mkdir: create missing parent directories; existing directory is OK
  --name <glob>            find: match entry basename (case-sensitive; * and ? wildcards)
  --type <kind>            find: any | file | directory | symlink | other (default any)
  --max-depth <n>          find: maximum directory depth 1..64 (default 64)
  --follow                 stat: follow symbolic links instead of inspecting the link itself
  --local, -L <port>:<host>:<port>  forward: local TCP forward on 127.0.0.1 (repeatable)
  --remote, -R <[bind:]port:<localHost>:<localPort>>  forward: remote forward via SSH server (repeatable; bind defaults to 127.0.0.1; port 0 lets server choose)
  --socks5 <port>          forward: local SOCKS5 proxy on 127.0.0.1
  --token <JWT>            GitHub mode: use a token from /api/cli-token (non-interactive)
  --passphrase-file <file> export/import: read backup passphrase from file (or EDGESSH_BACKUP_PASSPHRASE env; 12+ bytes)
  --agent                  Authenticate with the local SSH agent (private key stays local)
  --agent-socket <path>    SSH agent socket (default $SSH_AUTH_SOCK / Windows OpenSSH agent pipe)
  --agent-key <selector>   Agent key by SHA256 fingerprint, comment, or base64 public key (when multiple)
  --url <origin>           Override saved site (credentials remain origin-bound)

Recursive get/put, sync and find never follow symlinks; max 10,000 entries, 64 levels,
2 GiB upload total and 64 MiB download total (sync pull remote tree ≤64 MiB). Find reports
matched entries including symlink/other entries but does not descend into them; exceeding
10,000 scanned entries or a truncated directory listing returns truncated: true. Sync compares
size + mtime, overwrites changed files only with --force, and deletes extras only with --delete;
both are recursive and never follow symlinks. Forward local listeners bind only 127.0.0.1;
-R listens on the SSH server at bind address (default 127.0.0.1, subject to its forwarding policy)
and connects back to the fixed local target. Supports one SOCKS5 port and repeated -L/-R
options per connection; Ctrl+C or --timeout stops it.
No daemon or polling. Remote commands are not retried; get/put/sync transfers reconnect and resume automatically.
--passphrase-file and EDGESSH_BACKUP_PASSPHRASE supply the client-side encryption passphrase for
export/import (never sent to the server). Backups contain decrypted host credentials and keychain
private keys encrypted locally with scrypt + AES-256-GCM; keep the file and passphrase separate.
Import is non-transactional and creates new hosts/keys; use --dry-run to validate without writing.
--agent uses your local SSH agent for public-key authentication; the private key never leaves this machine.
ProxyJump hops keep using their saved credentials while the target host can use --agent. Pass --agent-key when the agent has multiple identities.
logout forgets CLI settings; cloudflared's shared token cache is separate.
`;
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { process.exitCode = signal === 'SIGINT' ? 130 : 143; controller.abort(new Error('Interrupted')); });
let client, timer, forwardConfig = null, sftpConfig = null, findConfig = null, agentIdentity = null;
let json = false;
try {
  const parsed = parseArgs({ allowPositionals: true, options: {
    url: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    timeout: { type: 'string' }, 'max-output': { type: 'string' }, fingerprint: { type: 'string' },
    'jump-fingerprint': { type: 'string' }, token: { type: 'string' },
    agent: { type: 'boolean' }, 'agent-socket': { type: 'string' }, 'agent-key': { type: 'string' },
    'passphrase-file': { type: 'string' },
    'accept-new': { type: 'boolean' }, force: { type: 'boolean' },
    delete: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    name: { type: 'string' }, type: { type: 'string' }, 'max-depth': { type: 'string' },
    recursive: { type: 'boolean', short: 'r' },
    parents: { type: 'boolean', short: 'p' },
    follow: { type: 'boolean' },
    local: { type: 'string', short: 'L', multiple: true },
    remote: { type: 'string', short: 'R', multiple: true },
    socks5: { type: 'string' },
    retries: { type: 'string' },
  } });
  const options = parsed.values;
  json = options.json || false;
  const [command, ...args] = parsed.positionals;
  if (!command || options.help || command === 'help') { process.stdout.write(help); }
  else {
    const arity = { login: [0, 0], logout: [0, 0], status: [0, 0], hosts: [0, 0], export: [1, 1], import: [1, 1], exec: [2, 2], connect: [1, 1], forward: [1, 1], ls: [1, 2], find: [1, 2], get: [3, 3], put: [3, 3], sync: [4, 4], mkdir: [2, 2], cat: [2, 2], rm: [2, 2], rmdir: [2, 2], mv: [3, 3], stat: [2, 2], chmod: [3, 3], chown: [3, 3], symlink: [3, 3], readlink: [2, 2], df: [1, 2] }[command];
    if (!arity || args.length < arity[0] || args.length > arity[1]) throw new Error('Invalid command or arguments. Run edgessh --help');
    if (options.recursive && !['rm', 'get', 'put', 'chmod', 'chown'].includes(command)) throw new Error('--recursive is only valid with rm, get, put, chmod or chown');
    if (options.parents && command !== 'mkdir') throw new Error('--parents is only valid with mkdir');
    if (options.delete && command !== 'sync') throw new Error('--delete is only valid with sync');
    if (options['dry-run'] && !['sync', 'import'].includes(command)) throw new Error('--dry-run is only valid with sync or import');
    if ((options.name !== undefined || options.type !== undefined || options['max-depth'] !== undefined) && command !== 'find') throw new Error('--name, --type and --max-depth are only valid with find');
    if (command === 'sync' && !['push', 'pull'].includes(args[1])) throw new Error('sync direction must be push or pull');
    if ((options['agent-socket'] !== undefined || options['agent-key'] !== undefined) && !options.agent) throw new Error('--agent-socket and --agent-key require --agent');
    if (options.agent && ['login', 'logout', 'status', 'hosts', 'export', 'import'].includes(command)) throw new Error('--agent is only valid for host connection commands');
    if (options['passphrase-file'] !== undefined && !['export', 'import'].includes(command)) throw new Error('--passphrase-file is only valid with export or import');
    if (options.follow && command !== 'stat') throw new Error('--follow is only valid with stat');
    if ((options.local !== undefined || options.remote !== undefined || options.socks5 !== undefined) && command !== 'forward') throw new Error('-L/--local, -R/--remote and --socks5 are only valid with forward');
    const fileTransfer = command === 'get' || command === 'put' || command === 'sync' || command === 'find';
    const longLived = fileTransfer || command === 'forward';
    const maxTimeout = longLived ? 86_400 : 600;
    options.timeout = Number(options.timeout ?? (command === 'exec' ? 60 : longLived ? 21_600 : 600));
    options['max-output'] = Number(options['max-output'] ?? 1024 * 1024);
    options.retries = Number(options.retries ?? 3);
    if (!Number.isInteger(options.timeout) || options.timeout < 1 || options.timeout > maxTimeout) throw new Error(`--timeout must be 1..${maxTimeout} seconds`);
    if (!Number.isInteger(options['max-output']) || options['max-output'] < 1 || options['max-output'] > 16 * 1024 * 1024) throw new Error('--max-output must be 1..16777216 bytes');
    if (!Number.isInteger(options.retries) || options.retries < 0 || options.retries > 10) throw new Error('--retries must be 0..10');
    if (command === 'forward') {
      const localSpecs = options.local === undefined ? [] : (Array.isArray(options.local) ? options.local : [options.local]);
      const remoteSpecs = options.remote === undefined ? [] : (Array.isArray(options.remote) ? options.remote : [options.remote]);
      const local = localSpecs.map(parseLocalForwardSpec);
      const remote = remoteSpecs.map(parseRemoteForwardSpec);
      const socksPort = options.socks5 === undefined ? undefined : parseSocks5Port(options.socks5);
      if (local.length === 0 && remote.length === 0 && socksPort === undefined) throw new Error('forward requires at least one -L/--local, -R/--remote or --socks5');
      const ports = new Set();
      for (const entry of local) {
        if (ports.has(entry.localPort)) throw new Error(`Duplicate local forward port ${entry.localPort}`);
        ports.add(entry.localPort);
      }
      if (socksPort !== undefined && ports.has(socksPort)) throw new Error('SOCKS5 port conflicts with a local forward port');
      const remotePorts = new Set();
      for (const entry of remote) {
        if (entry.remotePort === 0) continue;
        if (remotePorts.has(entry.remotePort)) throw new Error(`Duplicate remote forward port ${entry.remotePort}`);
        remotePorts.add(entry.remotePort);
      }
      forwardConfig = { local, socksPort, remote };
    }
    if (command === 'mkdir' && options.parents) sftpConfig = { type: 'sftp_mkdirp', path: args[1] };
    if (command === 'find') {
      const maxDepthRaw = options['max-depth'];
      let maxDepth = 64;
      if (maxDepthRaw !== undefined) {
        if (typeof maxDepthRaw !== 'string' || !/^\d{1,2}$/.test(maxDepthRaw) || Number(maxDepthRaw) < 1 || Number(maxDepthRaw) > 64) {
          throw new Error('--max-depth must be 1..64');
        }
        maxDepth = Number(maxDepthRaw);
      }
      const typeFilter = options.type ?? 'any';
      if (!['any', 'file', 'directory', 'symlink', 'other'].includes(typeFilter)) {
        throw new Error('--type must be any, file, directory, symlink or other');
      }
      const namePattern = options.name;
      if (namePattern !== undefined) compileFindNameFilter(namePattern);
      findConfig = { namePattern, typeFilter, maxDepth };
    }
    if (command === 'chmod') {
      sftpConfig = {
        type: 'sftp_chmod', path: args[2], mode: parseModeSpec(args[1]),
        ...(options.recursive ? { recursive: true } : {}),
      };
    } else if (command === 'chown') {
      const { uid, gid } = parseOwnershipSpec(args[1]);
      sftpConfig = {
        type: 'sftp_chown', path: args[2],
        ...(uid === undefined ? {} : { uid }), ...(gid === undefined ? {} : { gid }),
        ...(options.recursive ? { recursive: true } : {}),
      };
    } else if (command === 'symlink') {
      if (!args[1]) throw new Error('Symlink target cannot be empty');
      sftpConfig = { type: 'sftp_symlink', target: args[1], path: args[2] };
    } else if (command === 'readlink') {
      sftpConfig = { type: 'sftp_readlink', path: args[1] };
    } else if (command === 'stat') {
      sftpConfig = { type: 'sftp_stat', path: args[1], followSymlink: options.follow === true };
    } else if (command === 'df') {
      sftpConfig = { type: 'sftp_statvfs', path: args[1] || '.' };
    }
    for (const key of ['fingerprint', 'jump-fingerprint']) {
      if (options[key] && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(options[key])) throw new Error(`Invalid ${key}`);
    }
    const config = await loadConfig();
    if (command === 'logout') {
      await saveConfig({ knownHosts: {} });
      process.stdout.write(`${JSON.stringify({ ok: true, message: 'CLI settings removed. cloudflared shared token cache is unchanged.' })}\n`);
    } else {
      const origin = siteOrigin(options.url || config.origin || (() => { throw new Error('Run edgessh login --url https://ssh.example.com first'); })());
      timer = setTimeout(() => controller.abort(new Error('CLI operation timed out')), options.timeout * 1000);
      const { authProvider } = await health(origin, controller.signal);
      if (command === 'login') {
        const token = authProvider === 'github'
          ? (options.token || await githubBrowserLogin(origin, controller.signal, options.timeout * 1000))
          : await cloudflared(['login', origin], options.timeout * 1000, controller.signal);
        client = new Client(origin, token, controller.signal, authProvider === 'github' ? 'bearer' : 'access');
        const identity = await client.request('/api/auth/me');
        if (authProvider === 'github') {
          if (identity.provider !== 'github') throw new Error('Expected GitHub login mode');
          if (command === 'login') await saveConfig({ ...config, origin });
          await saveToken(origin, token);
        } else {
          if (identity.provider !== 'cloudflare') throw new Error('This CLI version requires AUTH_PROVIDER=cloudflare');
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
          const host = await hostByName(client, args[0]);
          if (command === 'connect' && (!process.stdin.isTTY || !process.stdout.isTTY || options.json)) throw new Error('connect requires an interactive terminal; agents should use exec');
          if (options.agent) {
            agentIdentity = await openAgentIdentity({ agentSocket: options['agent-socket'], agentKey: options['agent-key'] });
          }
          if (command === 'forward') {
            const main = await connect(client, host, options, 'tunnel', undefined, agentIdentity);
            await runForwardCommand(main, { local: forwardConfig.local, socksPort: forwardConfig.socksPort, remote: forwardConfig.remote, hostName: host.name }, {
              signal: controller.signal, json, stdout: process.stdout, stderr: process.stderr,
            });
          } else if (command === 'get' || command === 'put' || command === 'sync' || command === 'find') {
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
            const recursive = options.recursive === true;
            const force = options.force || false;
            const result = command === 'find'
              ? await findRemoteEntries(openChannel, args[1] || '.', {
                ...transferOptions,
                namePattern: findConfig.namePattern, typeFilter: findConfig.typeFilter, maxDepth: findConfig.maxDepth,
              })
              : command === 'sync'
                ? await syncDirectoryResumable(openChannel, args[1], args[2], args[3], {
                  ...transferOptions, force,
                  delete: options.delete === true, dryRun: options['dry-run'] === true,
                })
                : command === 'get'
                  ? (recursive
                    ? await downloadDirectoryResumable(openChannel, args[1], args[2], force, transferOptions)
                    : await downloadResumable(openChannel, args[1], args[2], force, transferOptions))
                  : (recursive
                    ? await uploadDirectoryResumable(openChannel, args[1], args[2], force, transferOptions)
                    : await uploadResumable(openChannel, args[1], args[2], force, transferOptions));
            process.stdout.write(`${JSON.stringify(result)}\n`);
          } else {
            const main = await connect(client, host, options, command === 'exec' ? 'exec' : command === 'connect' ? undefined : 'sftp', command === 'exec' ? args[1] : undefined, agentIdentity);
            if (command === 'exec') { const code = await execute(main, options); process.exitCode ||= code; }
            else if (command === 'connect') { const code = await terminal(main); process.exitCode ||= code; }
            else {
              const channel = await sftp(client, main);
              if (command === 'cat') {
                const { bytes, ...result } = await readTextRemote(channel, args[1]);
                if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
                else if (bytes.length > 0) process.stdout.write(bytes);
              } else if (sftpConfig) {
                channel.send({ ...sftpConfig, requestId: 'cli' });
                const result = await channel.until(`${sftpConfig.type}_result`);
                process.stdout.write(`${JSON.stringify(result)}\n`);
              } else {
                const recursive = command === 'rm' && options.recursive;
                const action = recursive ? 'rmtree' : { ls: 'list', mkdir: 'mkdir', rm: 'delete', rmdir: 'rmdir', mv: 'rename' }[command];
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
  const message = error instanceof Error ? error.message : String(error);
  if (json) process.stderr.write(`${JSON.stringify({ error: message })}\n`);
  else process.stderr.write(`edgessh: ${message}\n`);
  process.exitCode ||= 1;
} finally { clearTimeout(timer); try { agentIdentity?.client.close(); } catch { /* best-effort close */ } client?.close(); }
