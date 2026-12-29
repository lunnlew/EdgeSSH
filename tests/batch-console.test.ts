import assert from 'node:assert/strict';
import test from 'node:test';
import {
  batchAlerts, batchCsv, batchJson, buildBatchPayload, csvCell, extractInlineParams,
  formatDuration, hostStatus, isHostTruncated, parseRunbookParams, summarize,
  type BatchExecApiResponse, type BatchFormOptions,
} from '../frontend/src/features/batch/model.ts';

const response: BatchExecApiResponse = {
  jobId: 'job-1234',
  durationMs: 2345,
  timedOut: true,
  summary: { total: 2, ok: 1, failed: 1, skipped: 3 },
  results: [
    {
      hostId: 'alpha', name: 'Tokyo, "prod"', ok: true, exitCode: 0, durationMs: 120,
      stdout: 'ok\nline2', stderr: '', skipped: [],
      steps: [{ id: 's1', kind: 'command', ok: true, exitCode: 0, stdout: 'ok\nline2', stderr: '', durationMs: 120 }],
    },
    {
      hostId: 'beta', name: 'Singapore', ok: false, exitCode: 1, durationMs: 3400,
      stdout: 'partial', stderr: 'boom', error: 'Command exited with code 1', timedOut: true,
      skipped: [{ id: 's2', name: '磁盘检查', reason: 'condition' }],
      steps: [{
        id: 'parallel', kind: 'parallel', ok: false, exitCode: 1, stdout: 'partial', stderr: 'boom',
        durationMs: 3400, timedOut: true,
        children: [{ id: 's3', kind: 'command', ok: false, exitCode: 1, stdout: 'partial', stderr: 'boom', durationMs: 3400, truncated: true }],
      }],
    },
  ],
};

const baseForm: BatchFormOptions = {
  hosts: ['alpha', 'beta'],
  source: 'command',
  command: 'uname -a',
  runbookId: '',
  params: {},
  requiredParams: [],
  concurrency: 4,
  timeoutSeconds: 120,
  taskTimeoutSeconds: 30,
  maxOutputKiB: 64,
};

test('内联与 Runbook 参数提取兼容 YAML 列表、映射、JSON 与未声明占位符', () => {
  assert.deepEqual(extractInlineParams('echo {{target}} && df -h {{mount}} {{target}} {{host.name}}'), ['target', 'mount', 'host.name']);
  assert.deepEqual(parseRunbookParams('steps:\n  - command: "echo {{target}}"'), [{ name: 'target', required: true }]);
  assert.deepEqual(parseRunbookParams(`
params:
  - name: service
    required: true
    description: 服务名称
  - name: path
    default: /var/log
steps:
  - command: "systemctl status {{service}} && ls {{path}} {{host.name}}"
`), [
    { name: 'service', required: true, description: '服务名称' },
    { name: 'path', required: false, defaultValue: '/var/log' },
  ]);
  assert.deepEqual(parseRunbookParams(JSON.stringify({
    params: { env: { required: true }, region: 'ap-northeast' },
    steps: [{ command: 'echo {{env}} {{region}}' }],
  })), [
    { name: 'env', required: true },
    { name: 'region', required: false, defaultValue: 'ap-northeast' },
  ]);
});

test('buildBatchPayload 校验主机、并发、超时、输出上限与必填参数', () => {
  assert.deepEqual(buildBatchPayload(baseForm), {
    hosts: ['alpha', 'beta'], command: 'uname -a',
    concurrency: 4, timeoutMs: 120000, taskTimeoutMs: 30000, maxOutputBytes: 65536,
  });
  assert.deepEqual(buildBatchPayload({ ...baseForm, source: 'runbook', runbookId: 'rb-1', params: { env: 'prod' } }), {
    hosts: ['alpha', 'beta'], runbookId: 'rb-1', params: { env: 'prod' },
    concurrency: 4, timeoutMs: 120000, taskTimeoutMs: 30000, maxOutputBytes: 65536,
  });
  assert.throws(() => buildBatchPayload({ ...baseForm, hosts: [] }), /请选择 1\.\.20 台主机/);
  assert.throws(() => buildBatchPayload({ ...baseForm, hosts: Array.from({ length: 21 }, (_, i) => `h${i}`) }), /请选择/);
  assert.throws(() => buildBatchPayload({ ...baseForm, concurrency: 6 }), /并发数/);
  assert.throws(() => buildBatchPayload({ ...baseForm, timeoutSeconds: 601 }), /总超时/);
  assert.throws(() => buildBatchPayload({ ...baseForm, taskTimeoutSeconds: 301 }), /单命令超时/);
  assert.throws(() => buildBatchPayload({ ...baseForm, maxOutputKiB: 257 }), /输出上限/);
  assert.throws(() => buildBatchPayload({ ...baseForm, command: '   ' }), /请输入/);
  assert.throws(() => buildBatchPayload({ ...baseForm, source: 'runbook', runbookId: '' }), /Runbook/);
  assert.throws(() => buildBatchPayload({ ...baseForm, requiredParams: ['env'] }), /请填写必填参数：env/);
});

test('状态、截断、汇总与告警准确反映超时、部分失败和输出上限', () => {
  assert.equal(hostStatus(response.results[0]), 'ok');
  assert.equal(hostStatus(response.results[1]), 'timeout');
  assert.equal(isHostTruncated(response.results[0]), false);
  assert.equal(isHostTruncated(response.results[1]), true);
  assert.equal(formatDuration(120), '120 ms');
  assert.equal(formatDuration(2345), '2.35 s');
  assert.deepEqual(summarize(response), {
    jobId: 'job-1234', total: 2, ok: 1, failed: 1, skipped: 3,
    durationMs: 2345, timedOut: true, truncatedHosts: 1,
  });
  const alerts = batchAlerts(response);
  assert.equal(alerts.length, 4);
  assert.match(alerts[0], /总超时/);
  assert.match(alerts[1], /1 台主机执行失败/);
  assert.match(alerts[2], /输出达到上限并已截断/);
  assert.match(alerts[3], /3 个步骤按主机条件跳过/);
  assert.deepEqual(batchAlerts({ ...response, timedOut: false, summary: { total: 1, ok: 1, failed: 0, skipped: 0 }, results: [response.results[0]] }), []);
});

test('CSV/JSON 导出包含全部主机结果并正确转义多行与引号', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"\nnext'), '"say ""hi""\nnext"');
  assert.equal(csvCell(null), '');
  const csv = batchCsv(response);
  assert.ok(csv.startsWith('\uFEFFjobId,hostId,hostName,status,exitCode,durationMs,timedOut,truncated,skipped,stdout,stderr,error'));
  assert.equal(csv.trim().split('\r\n').length, 3);
  assert.match(csv, /"Tokyo, ""prod"""/);
  assert.match(csv, /"ok\nline2"/);
  assert.match(csv, /beta,Singapore,超时,1,3400,true,true,1/);
  const json = JSON.parse(batchJson(response, { concurrency: 4 }));
  assert.equal(json.jobId, 'job-1234');
  assert.equal(json.request.concurrency, 4);
  assert.equal(json.results[1].steps[0].children[0].truncated, true);
  assert.ok(json.exportedAt);
});
