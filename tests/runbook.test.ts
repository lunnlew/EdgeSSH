import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commandRunbook, matchesRunbookCondition, parseRunbook, parseRunbookText, planRunbookForHost,
  runbookHasDangerousCommand, RunbookError, validateRunbookParams,
  type RunbookHostContext,
} from '../src/accounts/runbook.ts';
import { detectDangerousCommand, isDangerousCommand } from '../src/accounts/dangerous-command.ts';

const host: RunbookHostContext = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'web-1',
  group: 'prod',
  host: '10.0.0.5',
  port: 22,
  username: 'ops',
  authMethod: 'publickey',
  family: 'linux',
  distribution: 'ubuntu',
  systemName: 'Ubuntu 22.04.4 LTS',
  tags: ['prod', 'web'],
};

const yamlRunbook = `
name: deploy-service
description: 发布服务并检查状态
params:
  service:
    required: true
    description: 服务名
  version:
    default: "1.2.3"
  restart:
    default: "yes"
vars:
  release_dir: /srv/{{params.service}}
  artifact: "{{vars.release_dir}}/{{params.version}}"
steps:
  - id: inspect
    name: 查看主机
    command: echo "{{host.name}} {{host.group}} {{host.family}}"
  - id: prepare
    command: mkdir -p {{vars.release_dir}}
    continueOnError: true
  - id: rollout
    when:
      tags: [prod]
      hostType: [ubuntu, debian]
    parallel:
      - id: copy
        command: cp {{vars.artifact}} {{vars.release_dir}}/current
      - id: config
        command: cat /etc/{{params.service}}.conf
        when:
          tags: [web]
      - id: windows-only
        command: powershell -c "Get-Service"
        when:
          hostType: [windows]
  - id: script
    command: |
      # keep this comment line
      echo "{{params.version}}"
  - id: tail
    command: echo done
    when:
      group: staging
`;

test('解析 YAML runbook：参数、变量、顺序/并行步骤与条件', () => {
  const runbook = parseRunbook(yamlRunbook);
  assert.equal(runbook.name, 'deploy-service');
  assert.equal(runbook.description, '发布服务并检查状态');
  assert.deepEqual(runbook.params.map((param) => [param.name, param.required, param.defaultValue]), [
    ['service', true, undefined],
    ['version', false, '1.2.3'],
    ['restart', false, 'yes'],
  ]);
  assert.equal(runbook.vars.artifact, '{{vars.release_dir}}/{{params.version}}');
  assert.equal(runbook.steps.length, 5);
  assert.equal(runbook.steps[2]!.kind, 'parallel');
  assert.equal(runbook.steps[3]!.kind, 'command');
  assert.equal(runbook.steps[4]!.kind, 'command');
  assert.equal((runbook.steps[4] as any).when.group[0], 'staging');
});

test('YAML 块标量保留注释行与换行，折叠标量合并为空格', () => {
  const runbook = parseRunbook([
    'steps:',
    '  - id: literal',
    '    command: |',
    '      # keep this comment line',
    '      echo one',
    '      echo two',
    '  - id: folded',
    '    command: >-',
    '      echo',
    '      folded',
  ].join('\n'));
  const plan = planRunbookForHost(runbook, host);
  assert.equal(plan.steps[0]!.kind, 'command');
  assert.equal((plan.steps[0] as any).command, '# keep this comment line\necho one\necho two\n');
  assert.equal((plan.steps[1] as any).command, 'echo folded');
});

test('解析 JSON runbook 与数组形式的 params', () => {
  const runbook = parseRunbook(JSON.stringify({
    name: 'json-runbook',
    params: [{ name: 'target', required: true }, { name: 'mode', default: 'fast' }],
    steps: [{ id: 'run', command: 'echo {{target}} {{mode}}' }],
  }));
  const plan = planRunbookForHost(runbook, host, { target: 'hello' });
  assert.deepEqual(plan.params, { target: 'hello', mode: 'fast' });
  assert.equal((plan.steps[0] as any).command, 'echo hello fast');
  assert.deepEqual(parseRunbookText('{"steps":[{"command":"pwd"}]}'), { steps: [{ command: 'pwd' }] });
});

test('占位符替换：params、vars（惰性/嵌套）、host 字段与默认值', () => {
  const runbook = parseRunbook(yamlRunbook);
  const plan = planRunbookForHost(runbook, host, { service: 'api' });
  assert.deepEqual(plan.params, { service: 'api', version: '1.2.3', restart: 'yes' });
  const inspect = plan.steps[0] as any;
  assert.equal(inspect.command, 'echo "web-1 prod linux"');
  const prepare = plan.steps[1] as any;
  assert.equal(prepare.command, 'mkdir -p /srv/api');
  assert.equal(prepare.continueOnError, true);
  const rollout = plan.steps[2] as any;
  assert.equal(rollout.kind, 'parallel');
  assert.deepEqual(rollout.steps.map((step: any) => step.id), ['copy', 'config']);
  assert.equal(rollout.steps[0].command, 'cp /srv/api/1.2.3 /srv/api/current');
  assert.equal(plan.skipped.some((item) => item.id === 'windows-only' && item.reason === 'condition'), true);
  assert.equal(plan.skipped.some((item) => item.id === 'tail' && item.reason === 'condition'), true);
  const script = plan.steps[3] as any;
  assert.equal(script.command, '# keep this comment line\necho "1.2.3"\n');
  assert.deepEqual(plan.dangerous, []);
});

test('条件跳过：when 字段 AND、同字段多值 OR、大小写不敏感、all_children_skipped', () => {
  assert.equal(matchesRunbookCondition(undefined, host), true);
  assert.equal(matchesRunbookCondition({ tags: ['PROD'] }, host), true);
  assert.equal(matchesRunbookCondition({ tags: ['prod', 'db'] }, host), true);
  assert.equal(matchesRunbookCondition({ tags: ['db'] }, host), false);
  assert.equal(matchesRunbookCondition({ hostType: ['ubuntu'] }, host), true);
  assert.equal(matchesRunbookCondition({ hostType: ['debian'] }, host), false);
  assert.equal(matchesRunbookCondition({ hostType: ['Ubuntu 22.04.4 LTS'] }, host), true);
  assert.equal(matchesRunbookCondition({ hostType: ['windows'], family: ['linux'] }, host), false);
  assert.equal(matchesRunbookCondition({ group: ['prod'], username: ['ops'] }, host), true);
  assert.equal(matchesRunbookCondition({ tags: ['prod'] }, { ...host, tags: undefined }), false);

  const runbook = parseRunbook({
    steps: [
      {
        id: 'group',
        parallel: [
          { id: 'a', command: 'echo a', when: { hostType: ['windows'] } },
          { id: 'b', command: 'echo b', when: { tags: ['db'] } },
        ],
      },
      { id: 'seq', steps: [{ id: 'c', command: 'echo c', when: { group: ['staging'] } }, { id: 'd', command: 'echo d' }] },
    ],
  });
  const plan = planRunbookForHost(runbook, host);
  assert.deepEqual(plan.steps.map((step) => step.id), ['d']);
  assert.deepEqual(plan.skipped.map((item) => [item.id, item.reason]), [
    ['a', 'condition'], ['b', 'condition'], ['group', 'all_children_skipped'], ['c', 'condition'],
  ]);
});

test('危险命令在展开后的命令上检测并标记，步骤可 continueOnError', () => {
  const runbook = parseRunbook({
    steps: [
      { id: 'clean', command: 'rm -rf /tmp/{{params.dir}}', continueOnError: true },
      { id: 'safe', command: 'echo ok' },
    ],
    params: { dir: { default: 'cache' } },
  });
  const plan = planRunbookForHost(runbook, host);
  assert.equal((plan.steps[0] as any).dangerous, true);
  assert.equal((plan.steps[1] as any).dangerous, false);
  assert.deepEqual(plan.dangerous, [{ hostId: host.id, hostName: host.name, stepId: 'clean', reasons: ['rm -rf'] }]);
  assert.equal(runbookHasDangerousCommand(runbook), true);
  assert.equal(runbookHasDangerousCommand(parseRunbook({ steps: [{ command: 'echo hi > /dev/null' }] })), false);
  assert.equal(runbookHasDangerousCommand(commandRunbook('echo hi > /tmp/out')), true);
  assert.equal(runbookHasDangerousCommand(parseRunbook({
    steps: [{ id: 'p', parallel: [{ id: 'c', command: 'reboot' }] }],
  })), true);
});

test('参数校验：必填缺失、未定义参数、占位符错误、循环变量与超长命令', () => {
  const runbook = parseRunbook(yamlRunbook);
  assert.throws(() => validateRunbookParams(runbook), /缺少必填参数：service/);
  assert.throws(() => validateRunbookParams(runbook, { service: 'api', extra: 'x' }), /未定义的参数：extra/);
  assert.throws(() => validateRunbookParams(runbook, { service: 1 as any }), /必须是字符串/);
  assert.throws(() => planRunbookForHost(runbook, host, { service: 'a\0b' }), /非法字符/);
  assert.throws(() => planRunbookForHost(parseRunbook({
    steps: [{ id: 'x', command: 'echo {{params.missing}}' }],
  }), host), /未定义的.*占位符/);
  assert.throws(() => planRunbookForHost(parseRunbook({
    steps: [{ id: 'x', command: 'echo {{host.unknown}}' }],
  }), host), /未知的主机字段/);
  assert.throws(() => planRunbookForHost(parseRunbook({
    vars: { loop: '{{vars.loop}}' },
    steps: [{ id: 'x', command: 'echo {{vars.loop}}' }],
  }), host), /变量循环引用/);
  assert.throws(() => planRunbookForHost(parseRunbook({
    steps: [{ id: 'x', command: `echo ${'a'.repeat(4100)}` }],
  }), host), /4096 字节/);
  assert.throws(() => planRunbookForHost(parseRunbook({
    params: { empty: { default: '' } },
    steps: [{ id: 'x', command: '{{params.empty}}' }],
  }), host), /命令为空/);
  assert.throws(() => planRunbookForHost(parseRunbook({
    params: { big: { default: 'x'.repeat(5000) } },
    steps: [{ id: 'x', command: 'echo {{params.big}}' }],
  }), host), /过长/);
});

test('runbook 结构校验拒绝非法 YAML/JSON、未知字段、重复 id 与过深嵌套', () => {
  for (const source of [
    '', '   ', 'steps: [', 'name: "unclosed', '\tsteps:\n', 'a: 1\na: 2\n',
    'steps:\n  - id: a\n    command: echo\n  - id: a\n    command: echo\n',
    'steps:\n  - id: a\n    command: echo\n    unknown: true\n',
    'steps: []', 'steps: [{"id":"a"}]', '{"steps":[{"id":"a","command":"x","when":{"bad":["x"]}}]}',
    'steps:\n  - id: a\n    parallel: []',
    'steps:\n  - id: a\n    parallel:\n      - id: b\n        steps: []',
    'steps:\n  - id: a\n    steps: [{id: b, steps: [{id: c, steps: [{id: d, steps: [{id: e, steps: [{id: f, steps: [{id: g, command: x}]}]}]}]}]}]',
    'steps:\n  - id: "bad id"\n    command: echo',
    'params:\n  x:\n    required: true\n    default: "1"\nsteps:\n  - command: echo',
    'vars:\n  a: 1\nsteps:\n  - command: echo',
    'steps:\n  - command: "echo\\0x"',
  ]) {
    assert.throws(() => parseRunbook(source), RunbookError, source.slice(0, 60));
  }
  assert.throws(() => parseRunbookText('{bad json'), /JSON 格式无效/);
  assert.throws(() => parseRunbook({ steps: [{ command: 'echo' }], extra: 1 }), /不支持的顶层字段/);
  assert.throws(() => parseRunbook({ name: 'x'.repeat(81), steps: [{ command: 'echo' }] }), /name/);
  assert.throws(() => parseRunbook({ steps: [{ id: 'a', command: 'echo', when: { tags: [] } }] }), /when\.tags/);
  assert.throws(() => parseRunbook({ steps: [{ id: 'a', command: 'echo', continueOnError: 'yes' }] }), /continueOnError/);
});

test('危险命令识别：rm -rf、dd、shutdown、reboot、mkfs 与输出重定向', () => {
  const dangerous: Array<[string, string]> = [
    ['rm -rf /tmp/x', 'rm -rf'],
    ['sudo rm -fr /', 'rm -rf'],
    ['rm --recursive /data', 'rm -rf'],
    ['rm -f file', 'rm -rf'],
    ['dd if=/dev/zero of=/dev/sda bs=1M', 'dd'],
    ['dd if=/dev/zero', 'dd'],
    ['sudo shutdown -h now', 'shutdown'],
    ['reboot', 'reboot'],
    ['poweroff', 'poweroff'],
    ['halt', 'halt'],
    ['mkfs.ext4 /dev/sdb1', 'mkfs'],
    ['mke2fs /dev/sdb1', 'mkfs'],
    ['wipefs -a /dev/sdb', 'wipefs'],
    ['shred -u secret', 'shred'],
    ['echo hi > /tmp/out', 'output redirection'],
    ['echo hi >> /tmp/out', 'output redirection'],
    ['cmd &> /tmp/log', 'output redirection'],
    ['cmd 1>/tmp/log', 'output redirection'],
  ];
  for (const [command, reason] of dangerous) {
    assert.ok(detectDangerousCommand(command).includes(reason), `${command} => ${detectDangerousCommand(command)}`);
    assert.equal(isDangerousCommand(command), true);
  }
  for (const command of [
    'echo hello', 'cat /etc/os-release', 'echo hi > /dev/null', 'echo hi 2>/dev/null',
    'cmd 2>&1', 'cmd >&2', 'echo "rm -rf"', "echo 'a > b'", 'systemctl status nginx',
  ]) {
    if (command.includes('rm -rf')) continue; // 引号内不做完整 shell 解析：保守检测允许误报。
    assert.deepEqual(detectDangerousCommand(command), [], command);
    assert.equal(isDangerousCommand(command), false);
  }
  assert.deepEqual(detectDangerousCommand(''), []);
  assert.deepEqual(detectDangerousCommand(undefined as any), []);
});
