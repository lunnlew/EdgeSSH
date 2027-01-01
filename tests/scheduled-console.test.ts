import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import test from 'node:test';
import {
  buildSchedulePayload, formatSuccessRate, scheduleToForm, scheduledRunStatusLabel, toDateTimeLocal,
  type ScheduleFormOptions,
} from '../frontend/src/features/scheduled/model.ts';

const baseSchedule: ScheduleFormOptions = {
  mode: 'once',
  intervalMinutes: 15,
  dailyTime: '09:00',
  weeklyDay: 1,
  weeklyTime: '09:00',
  customCron: '',
  runAt: '',
};

setLanguage('zh-CN');

test('定时任务模型（Q4）：一次性调度载荷与表单回填', () => {
  const target = Date.now() + 3_600_000;
  const local = toDateTimeLocal(target);
  const expected = Date.parse(local);
  assert.deepEqual(buildSchedulePayload({ ...baseSchedule, mode: 'once', runAt: local }), {
    scheduleType: 'once', runAt: expected,
  });
  const form = scheduleToForm({ type: 'once', runAt: expected });
  assert.equal(form.mode, 'once');
  assert.equal(form.runAt, local);
  assert.equal(form.intervalMinutes, 15);

  assert.throws(() => buildSchedulePayload({ ...baseSchedule, runAt: '' }), /请选择一次性任务的执行时刻/);
  assert.throws(() => buildSchedulePayload({ ...baseSchedule, runAt: 'not-a-date' }), /格式无效/);
  assert.throws(
    () => buildSchedulePayload({ ...baseSchedule, runAt: toDateTimeLocal(Date.now() - 3_600_000) }),
    /未来时间/,
  );
  assert.throws(
    () => buildSchedulePayload({ ...baseSchedule, runAt: toDateTimeLocal(Date.now() + 400 * 86_400_000) }),
    /366 天/,
  );

  // 其他调度类型的表单回填仍保持原有行为，并带空 runAt 字段。
  const intervalForm = scheduleToForm({ type: 'interval', minutes: 30 });
  assert.equal(intervalForm.mode, 'interval');
  assert.equal(intervalForm.intervalMinutes, 30);
  assert.equal(intervalForm.runAt, '');
  assert.equal(scheduleToForm({ type: 'cron', expr: '30 9 * * *' }).mode, 'daily');
  assert.equal(scheduleToForm({ type: 'cron', expr: '*/5 * * * *' }).mode, 'custom');
  assert.equal(scheduleToForm({ type: 'cron', expr: '*/5 * * * *' }).customCron, '*/5 * * * *');
});

test('定时任务模型（Q4）：运行状态与 7 天成功率展示文案', () => {
  assert.equal(scheduledRunStatusLabel('ok'), '成功');
  assert.equal(scheduledRunStatusLabel('failed'), '失败');
  assert.equal(scheduledRunStatusLabel('refused'), '已拒绝');
  assert.equal(formatSuccessRate(undefined), '7 天成功率：暂无数据');
  assert.equal(formatSuccessRate({ ok: 0, failed: 0, refused: 0, total: 0, successRate: null }), '7 天成功率：暂无数据');
  assert.equal(
    formatSuccessRate({ ok: 4, failed: 1, refused: 0, total: 5, successRate: 80 }),
    '7 天成功率：80%（成功 4 · 失败 1 · 拒绝 0）',
  );
});
