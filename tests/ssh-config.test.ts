import test from 'node:test';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import assert from 'node:assert/strict';
import { MAX_SSH_CONFIG_BYTES, MAX_SSH_CONFIG_HOSTS, parseSshConfig } from '../frontend/src/features/hosts/ssh-config.ts';

setLanguage('zh-CN');

test('解析 Host 别名、HostName、User、Port，并按首个值合并配置块', () => {
  const parsed = parseSshConfig(`
# global defaults before any Host block
ServerAliveInterval 30

Host web1 web2
  HostName web.example.com
  User deploy
  Port 2222

Host web2
  User other
  Port 2200

Host *
  User ops
  Port 2200
`);
  assert.equal(parsed.warnings.length, 0);
  assert.deepEqual(parsed.hosts.map((host) => host.alias), ['web1', 'web2']);
  const [web1, web2] = parsed.hosts;
  assert.deepEqual(web1, {
    alias: 'web1', host: 'web.example.com', port: 2222, username: 'deploy', jumps: [], warnings: [],
  });
  // OpenSSH 首个获得的值生效：后续 Host * 与重复 Host web2 不会覆盖前面已解析的 User/Port。
  assert.deepEqual(web2, {
    alias: 'web2', host: 'web.example.com', port: 2222, username: 'deploy', jumps: [], warnings: [],
  });
});

test('通配模式可作为后续默认值，且不单独生成主机', () => {
  const parsed = parseSshConfig(`
Host *.example.org
  User ops
  Port 2200

Host app.example.org
  HostName 198.51.100.10
`);
  assert.equal(parsed.hosts.length, 1);
  assert.equal(parsed.hosts[0].alias, 'app.example.org');
  assert.equal(parsed.hosts[0].host, '198.51.100.10');
  assert.equal(parsed.hosts[0].username, 'ops');
  assert.equal(parsed.hosts[0].port, 2200);
});

test('支持引号、注释、关键字大小写与 Key=Value 写法', () => {
  const parsed = parseSshConfig(`
HOST "quoted-box"
  hostname=box.example.com # inline comment
  USER "ops user"
  port=2201
  identityfile "~/.ssh/box key"

Host 'single'
  HostName single.example.com
`);
  assert.equal(parsed.hosts.length, 2);
  assert.equal(parsed.hosts[0].alias, 'quoted-box');
  assert.equal(parsed.hosts[0].host, 'box.example.com');
  assert.equal(parsed.hosts[0].username, 'ops user');
  assert.equal(parsed.hosts[0].port, 2201);
  assert.equal(parsed.hosts[0].identityFile, '~/.ssh/box key');
  assert.match(parsed.hosts[0].warnings.join('\n'), /IdentityFile/);
  assert.equal(parsed.hosts[1].host, 'single.example.com');
  assert.equal(parsed.hosts[1].port, 22);
  assert.match(parsed.hosts[1].warnings.join('\n'), /未指定 User/);
});

test('ProxyJump 支持别名解析、字面地址、IPv6 与 none', () => {
  const parsed = parseSshConfig(`
Host bastion
  HostName 203.0.113.10
  User jump-admin
  Port 2222

Host app
  HostName 10.0.0.5
  User app
  ProxyJump bastion

Host app2
  HostName 10.0.0.6
  ProxyJump ops@[2001:db8::1]:2200,bastion

Host direct
  HostName direct.example.com
  ProxyJump none
`);
  const app = parsed.hosts.find((host) => host.alias === 'app')!;
  assert.deepEqual(app.jumps, [{ host: '203.0.113.10', port: 2222, username: 'jump-admin' }]);
  assert.ok(app.warnings.some((warning) => warning.includes('ProxyJump')));
  const app2 = parsed.hosts.find((host) => host.alias === 'app2')!;
  assert.deepEqual(app2.jumps, [
    { host: '2001:db8::1', port: 2200, username: 'ops' },
    { host: '203.0.113.10', port: 2222, username: 'jump-admin' },
  ]);
  const direct = parsed.hosts.find((host) => host.alias === 'direct')!;
  assert.deepEqual(direct.jumps, []);
});

test('超过 4 跳或无效的 ProxyJump 不导入跳板机链并给出提示', () => {
  const chain = Array.from({ length: 5 }, (_, index) => `10.0.0.${index + 1}`).join(',');
  const parsed = parseSshConfig(`
Host too-deep
  HostName target.example.com
  ProxyJump ${chain}

Host bad-target
  HostName target.example.com
  ProxyJump "host:notaport"

Host self-loop
  HostName self.example.com
  ProxyJump self-loop
`);
  const tooDeep = parsed.hosts.find((host) => host.alias === 'too-deep')!;
  assert.deepEqual(tooDeep.jumps, []);
  assert.match(tooDeep.warnings.join('\n'), /超过 4 跳/);
  const bad = parsed.hosts.find((host) => host.alias === 'bad-target')!;
  assert.deepEqual(bad.jumps, []);
  assert.match(bad.warnings.join('\n'), /无法解析 ProxyJump/);
  const loop = parsed.hosts.find((host) => host.alias === 'self-loop')!;
  assert.deepEqual(loop.jumps, []);
  assert.match(loop.warnings.join('\n'), /自身/);
});

test('忽略 Match、Include、ProxyCommand 与无效端口', () => {
  const parsed = parseSshConfig(`
Include ~/.ssh/extra.conf
Host kept
  HostName kept.example.com
  Port 99999
  ProxyCommand nc %h %p
Match exec "true"
  HostName should-not-apply.example.com
Host after-match
  HostName after.example.com
`);
  assert.deepEqual(parsed.hosts.map((host) => host.alias), ['kept', 'after-match']);
  assert.equal(parsed.hosts[0].host, 'kept.example.com');
  assert.equal(parsed.hosts[0].port, 22);
  assert.match(parsed.hosts[0].warnings.join('\n'), /未指定 User/);
  assert.equal(parsed.hosts[1].host, 'after.example.com');
  const globalWarnings = parsed.warnings.join('\n');
  assert.match(globalWarnings, /ProxyCommand/);
  assert.match(globalWarnings, /Match/);
  assert.match(globalWarnings, /Include/);
  assert.match(globalWarnings, /端口无效/);
});

test('仅有通配 Host 时不生成主机，超过上限与超大输入受控', () => {
  assert.match(parseSshConfig('Host *\n  User root\n').warnings.join('\n'), /未找到可导入/);
  const many = Array.from({ length: MAX_SSH_CONFIG_HOSTS + 5 }, (_, index) => `Host box${index}\n  HostName 192.0.2.${(index % 250) + 1}\n`).join('');
  const limited = parseSshConfig(many);
  assert.equal(limited.hosts.length, MAX_SSH_CONFIG_HOSTS);
  assert.match(limited.warnings.join('\n'), /仅显示前 200 个/);
  const oversized = parseSshConfig('x'.repeat(MAX_SSH_CONFIG_BYTES + 1));
  assert.deepEqual(oversized.hosts, []);
  assert.match(oversized.warnings.join('\n'), /超过 256 KiB/);
});
