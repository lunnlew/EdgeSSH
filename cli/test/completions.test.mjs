import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS, CLI_OPTIONS, COMPLETION_SHELLS, completionsScript } from '../lib/completions.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

test('completionsScript renders non-empty scripts covering commands and options for all shells', () => {
  const requiredCommands = ['login', 'status', 'logout', 'hosts', 'export', 'import', 'exec', 'git-ssh', 'runbook', 'scheduled', 'history', 'record', 'snippets', 'keychain', 'recordings', 'health', 'forward-rules', 'alert-channels', 'folder-exports', 'processes', 'logs', 'forward', 'connect', 'ls', 'get', 'put', 'mkdir', 'rm', 'rmdir', 'mv', 'completions'];
  const requiredOptions = ['--json', '--json-stream', '--local', '--socks', '--bind', '--on-conflict', '--passphrase-file', '--agent', '--timeout', '--stdin', '--hosts', '--param', '--command', '--file', '--concurrency', '--task-timeout', '--confirm-dangerous', '--limit', '--range', '--enable', '--disable', '--watch', '--follow', '--lines', '--source', '--path'];
  for (const command of requiredCommands) assert.ok(CLI_COMMANDS.includes(command), `missing command ${command}`);
  for (const option of requiredOptions) assert.ok(CLI_OPTIONS.includes(option), `missing option ${option}`);
  for (const shell of COMPLETION_SHELLS) {
    const script = completionsScript(shell);
    assert.equal(typeof script, 'string');
    assert.ok(script.length > 200, `${shell} script is unexpectedly short`);
    for (const command of requiredCommands) assert.ok(script.includes(command), `${shell} script missing command ${command}`);
    for (const option of requiredOptions) {
      assert.ok(script.includes(option.slice(2)) || (shell === 'zsh' && option === '--json-stream'), `${shell} script missing option ${option}`);
    }
    for (const word of ['bash', 'zsh', 'fish']) assert.ok(script.includes(word), `${shell} script missing completions shell ${word}`);
    for (const subcommand of ['save', 'list', 'run', 'check', 'remove', 'export', 'import']) assert.ok(script.includes(subcommand), `${shell} script missing forward subcommand ${subcommand}`);
    for (const subcommand of ['list', 'show', 'toggle', 'run', 'diagnostics', 'routes', 'download']) assert.ok(script.includes(subcommand), `${shell} script missing scheduled/history/readonly/observability subcommand ${subcommand}`);
    for (const strategy of ['create', 'skip', 'overwrite', 'rename']) assert.ok(script.includes(strategy), `${shell} script missing on-conflict strategy ${strategy}`);
  }
  assert.match(completionsScript('bash'), /complete -F _edgessh_completions edgessh/);
  assert.match(completionsScript('zsh'), /^#compdef edgessh/);
  assert.match(completionsScript('zsh'), /compdef _edgessh edgessh/);
  assert.match(completionsScript('fish'), /complete -c edgessh/);
  assert.match(completionsScript('zsh'), /--hosts\[runbook:/);
  assert.match(completionsScript('zsh'), /--watch\[processes:/);
  assert.match(completionsScript('zsh'), /alert-channels command/);
  assert.match(completionsScript('fish'), /-l hosts -r -d 'runbook: host IDs or names'/);
  assert.match(completionsScript('fish'), /-l confirm-dangerous -d 'runbook: confirm dangerous commands'/);
  assert.match(completionsScript('fish'), /folder-exports/);
  assert.match(completionsScript('fish'), /-l watch -d 'processes:/);
  assert.match(completionsScript('bash'), /ALERT_CHANNELS_SUBCOMMANDS|alert-channels/);
  assert.throws(() => completionsScript('powershell'), error => error.kind === 'usage' && /Unsupported shell/.test(error.message));
});

test('edgessh completions prints scripts without requiring login or network access', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-completions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'missing-config.json') };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  for (const shell of COMPLETION_SHELLS) {
    const result = spawnSync(process.execPath, [bin, 'completions', shell], { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, completionsScript(shell));
  }
  const bashCheck = spawnSync('bash', ['-n'], { input: completionsScript('bash'), encoding: 'utf8' });
  if (!bashCheck.error) assert.equal(bashCheck.status, 0, bashCheck.stderr);

  const invalid = spawnSync(process.execPath, [bin, 'completions', 'powershell'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /^edgessh: \[usage\] Unsupported shell: powershell/);
  const missing = spawnSync(process.execPath, [bin, 'completions'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Invalid command or arguments/);
});
