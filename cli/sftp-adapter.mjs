#!/usr/bin/env node
import { loadConfig, openAuthSession, siteOrigin } from './lib/config.mjs';
import { Client } from './lib/client.mjs';
import { connect } from './lib/operations.mjs';
import { openRawSftp, parseSftpAdapterArgs, runRawSftp, SFTP_ADAPTER_TIMEOUT_SECONDS } from './lib/sftp-adapter.mjs';
import { DaemonClient } from './lib/daemon-client.mjs';
import { daemonCliVersion } from './lib/daemon.mjs';
import { cliError, exitCodeForKind, hasErrorKind } from './lib/errors.mjs';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { process.exitCode = signal === 'SIGINT' ? 130 : 143; controller.abort(new Error('Interrupted')); });
}
let client;
let timer;
try {
  const { selector } = parseSftpAdapterArgs(process.argv.slice(2));
  const config = await loadConfig();
  const origin = siteOrigin(config.origin || (() => { throw cliError('auth', 'Run edgessh login --url https://ssh.example.com first'); })());
  timer = setTimeout(() => controller.abort(new Error('CLI operation timed out')), SFTP_ADAPTER_TIMEOUT_SECONDS * 1000);
  const session = await openAuthSession(origin, controller.signal, { config });
  const daemon = await DaemonClient.ensure(process.env, { cliVersion: await daemonCliVersion() });
  client = new Client(origin, session.auth.token, controller.signal, session.auth.mode, { refreshAuth: session.refreshAuth, daemon });
  const main = await connect(client, selector, { timeout: SFTP_ADAPTER_TIMEOUT_SECONDS }, 'sftp');
  const { channel, initialCredit } = await openRawSftp(client, main);
  const exitCode = await runRawSftp(channel, initialCredit, {
    stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
  }, controller.signal);
  process.exitCode ||= exitCode;
} catch (error) {
  if (controller.signal.aborted && controller.signal.reason instanceof Error && controller.signal.reason.message === 'Interrupted') {
    // Signal handlers already set the conventional 130/143 exit code.
  } else {
    const kind = hasErrorKind(error) ? error.kind : 'remote';
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`edgessh-sftp: [${kind}] ${message}\n`);
    process.exitCode ||= exitCodeForKind(kind);
  }
} finally {
  clearTimeout(timer);
  client?.close();
}
