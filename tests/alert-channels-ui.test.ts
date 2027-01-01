import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ALERT_CHANNEL_TYPES, ALERT_CHANNEL_TYPE_LABELS, ALERT_EVENT_LABELS, ALERT_EVENT_TYPES,
  buildAlertChannelPayload, channelTypeLabel, emptyAlertChannelForm, emptyRoutesMap, eventLabel,
  formatChannelEvents, formatLastTest, formFromChannel, maskedUrlPlaceholder, normalizeRoutesMap,
  setRouteAssignment, toggleEventSelection, tokenPlaceholder, validateAlertChannelForm,
  type AlertChannelFormState,
} from '../frontend/public/alert-channels-panel.js';
import { alertChannelsTemplate } from '../frontend/public/alert-channels-panel.js';

const validForm = (overrides: Partial<AlertChannelFormState> = {}): AlertChannelFormState => ({
  ...emptyAlertChannelForm(),
  name: '运维告警群',
  type: 'generic',
  url: 'https://hooks.example.com/services/abc',
  events: ['host_offline'],
  ...overrides,
});

test('C7 前端表单校验：URL 仅 https、类型白名单、Telegram chat_id 与长度限制，中英文提示齐全', () => {
  assert.equal(validateAlertChannelForm(validForm(), false), null);
  assert.equal(validateAlertChannelForm(validForm({ name: '  ' }), false)![0], '请输入渠道名称。');
  assert.equal(validateAlertChannelForm(validForm({ name: '  ' }), false)![1], 'Enter a channel name.');
  const longName = validateAlertChannelForm(validForm({ name: 'x'.repeat(81) }), false)!;
  assert.match(longName[0], /80/);
  assert.match(longName[1], /80/);
  assert.equal(validateAlertChannelForm(validForm({ name: 'bad\nname' }), false)![0], '渠道名称需为 1–80 个可见字符。');

  // 新建必须填写 https URL；编辑时留空表示保持原值。
  assert.equal(validateAlertChannelForm(validForm({ url: '' }), false)![0], '请输入 Webhook 地址。');
  assert.equal(validateAlertChannelForm(validForm({ url: '' }), true), null);
  for (const url of ['http://hooks.example.com/x', 'not-a-url', 'https://user:pass@hooks.example.com/x', 'https://hooks.example.com/a b']) {
    const error = validateAlertChannelForm(validForm({ url }), false);
    assert.ok(error, `expected invalid url: ${url}`);
    assert.ok(error[0].length > 0 && error[1].length > 0);
  }
  assert.equal(validateAlertChannelForm(validForm({ url: 'https://user:pass@hooks.example.com/x' }), false)![0], 'Webhook 地址不能包含用户名或密码。');

  // 类型白名单。
  const badType = validateAlertChannelForm(validForm({ type: 'email' as any }), false)!;
  assert.equal(badType[0], '不支持的告警渠道类型。');
  assert.equal(badType[1], 'Unsupported alert channel type.');

  // Telegram 必须有合法 chat_id，其它类型不要求。
  assert.ok(validateAlertChannelForm(validForm({ type: 'telegram', chatId: '' }), false));
  assert.ok(validateAlertChannelForm(validForm({ type: 'telegram', chatId: 'bad chat' }), false));
  assert.equal(validateAlertChannelForm(validForm({ type: 'telegram', chatId: '-1001234567890' }), false), null);
  assert.equal(validateAlertChannelForm(validForm({ type: 'telegram', chatId: '@ops_alerts' }), false), null);
  assert.equal(validateAlertChannelForm(validForm({ type: 'slack', chatId: '' }), false), null);

  // 令牌控制字符与模板长度。
  assert.ok(validateAlertChannelForm(validForm({ token: 'bad\ntoken' }), false));
  assert.ok(validateAlertChannelForm(validForm({ token: 't'.repeat(513) }), false));
  assert.ok(validateAlertChannelForm(validForm({ template: 'x'.repeat(2001) }), false));
  assert.equal(validateAlertChannelForm(validForm({ template: '{{title}}\n{{body}}' }), false), null);
});

test('C7 前端编辑语义：敏感字段不回显、编辑留空保持不变、完整载荷构造', () => {
  const channel = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Slack Ops', type: 'slack' as const, enabled: true, events: ['host_offline', 'cert_expiring'] as any,
    maskedUrl: 'https://hooks.slack.com/services/****', urlHost: 'hooks.slack.com', hasToken: true,
    template: '{{title}}', createdAt: 1, updatedAt: 2,
  };
  const form = formFromChannel(channel);
  assert.equal(form.url, '');
  assert.equal(form.token, '');
  assert.equal(form.clearToken, false);
  assert.equal(form.enabled, true);
  assert.deepEqual(form.events, ['host_offline', 'cert_expiring']);
  form.events.push('cron_alert');
  assert.deepEqual(channel.events, ['host_offline', 'cert_expiring'], '编辑表单事件应为副本');
  assert.match(maskedUrlPlaceholder(channel, 'zh-CN'), /hooks\.slack\.com\/services\/\*\*\*\*（留空保持不变）/);
  assert.match(maskedUrlPlaceholder(channel, 'en'), /leave blank to keep/);
  assert.equal(tokenPlaceholder(channel, 'zh-CN'), '已配置令牌（留空保持不变）');
  assert.equal(tokenPlaceholder(channel, 'en'), 'Token configured (leave blank to keep)');
  assert.equal(tokenPlaceholder({ hasToken: false }, 'zh-CN'), '未配置令牌（可选）');

  // 编辑时留空 URL/令牌：请求体省略这两个字段，保持服务端原值。
  const kept = buildAlertChannelPayload({ ...form, events: ['host_offline'] }, true);
  assert.equal('url' in kept, false);
  assert.equal('token' in kept, false);
  assert.equal(kept.name, 'Slack Ops');
  assert.equal(kept.template, '{{title}}');

  // 编辑时显式填写新 URL/令牌则提交；清空令牌使用 clearToken。
  const replaced = buildAlertChannelPayload({
    ...form, url: ' https://hooks.slack.com/services/new ', token: ' new-token ', clearToken: true,
  }, true);
  assert.equal(replaced.url, 'https://hooks.slack.com/services/new');
  assert.equal(replaced.token, 'new-token');
  assert.equal(replaced.clearToken, true);

  // 新建：URL 必填字段会进入载荷；Telegram 带 chatId；模板去空白。
  const created = buildAlertChannelPayload({
    ...emptyAlertChannelForm(), name: 'TG', type: 'telegram', url: ' https://api.telegram.org/botx/sendMessage ',
    chatId: ' -100123 ', template: ' {{body}} ', events: ['cron_alert'],
  }, false);
  assert.equal(created.url, 'https://api.telegram.org/botx/sendMessage');
  assert.equal(created.chatId, '-100123');
  assert.equal(created.template, '{{body}}');
  assert.equal(created.enabled, true);
  assert.deepEqual(created.events, ['cron_alert']);
  const clearedTemplate = buildAlertChannelPayload({ ...form, template: '   ' }, true);
  assert.equal(clearedTemplate.template, '');
});

test('C7 前端事件路由模型：勾选顺序稳定、事件-渠道映射增删与缺省值', () => {
  assert.deepEqual(ALERT_EVENT_TYPES, [
    'host_offline', 'host_recovered', 'host_health_degraded', 'cert_expiring',
    'cert_expired', 'cron_alert', 'scheduled_batch_failed', 'scheduled_batch_success',
  ]);
  assert.deepEqual(ALERT_CHANNEL_TYPES, ['generic', 'feishu', 'slack', 'discord', 'telegram']);

  assert.deepEqual(toggleEventSelection([], 'cert_expiring', true), ['cert_expiring']);
  assert.deepEqual(
    toggleEventSelection(['cert_expiring', 'host_offline'], 'cron_alert', true),
    ['host_offline', 'cert_expiring', 'cron_alert'],
  );
  assert.deepEqual(toggleEventSelection(['host_offline', 'cert_expiring'], 'host_offline', false), ['cert_expiring']);
  assert.deepEqual(toggleEventSelection(['host_offline'], 'host_offline', true), ['host_offline'], '重复勾选不重复');

  const empty = emptyRoutesMap();
  for (const event of ALERT_EVENT_TYPES) assert.deepEqual(empty[event], []);
  assert.deepEqual(normalizeRoutesMap({ host_offline: ['a', 'b'], unknown: ['x'], cert_expired: 'bad' } as any).host_offline, ['a', 'b']);
  assert.deepEqual(normalizeRoutesMap({ cert_expired: 'bad' } as any).cert_expired, []);

  const assigned = setRouteAssignment(empty, 'host_offline', 'ch-1', true);
  assert.deepEqual(assigned.host_offline, ['ch-1']);
  const reassigned = setRouteAssignment(assigned, 'cert_expiring', 'ch-1', true);
  assert.deepEqual(reassigned.host_offline, ['ch-1']);
  assert.deepEqual(reassigned.cert_expiring, ['ch-1']);
  const removed = setRouteAssignment(reassigned, 'host_offline', 'ch-1', false);
  assert.deepEqual(removed.host_offline, []);
  assert.deepEqual(removed.cert_expiring, ['ch-1']);
});

test('C7 前端文案：事件/类型中英文标签与测试结果/路由摘要', () => {
  for (const event of ALERT_EVENT_TYPES) {
    const [zh, en] = ALERT_EVENT_LABELS[event];
    assert.ok(zh.length > 0 && en.length > 0);
    assert.equal(eventLabel(event, 'zh-CN'), zh);
    assert.equal(eventLabel(event, 'en'), en);
  }
  for (const type of ALERT_CHANNEL_TYPES) {
    const [zh, en] = ALERT_CHANNEL_TYPE_LABELS[type];
    assert.ok(zh.length > 0 && en.length > 0);
    assert.equal(channelTypeLabel(type, 'en'), en);
  }
  assert.equal(formatChannelEvents([], 'zh-CN'), '未路由任何事件');
  assert.equal(formatChannelEvents([], 'en'), 'No events routed');
  assert.equal(formatChannelEvents(['host_offline', 'cron_alert'], 'zh-CN'), '主机离线、定时巡检告警');
  assert.equal(formatChannelEvents(['host_offline', 'cron_alert'], 'en'), 'Host offline, Cron alert');
  assert.equal(formatLastTest(undefined, undefined, 'zh-CN'), '尚未测试');
  assert.equal(formatLastTest(undefined, undefined, 'en'), 'Not tested yet');
  assert.match(formatLastTest('ok', 1_800_000_000_000, 'zh-CN'), /^测试成功 · /);
  assert.match(formatLastTest('http_500', 1_800_000_000_000, 'en'), /^Test failed \(http_500\) · /);
});

test('C7 告警渠道面板模板：包含表单/列表/路由节点与中英双语属性', () => {
  const html = alertChannelsTemplate();
  for (const id of [
    'alert-channels-status', 'alert-channel-form', 'alert-channel-name',
    'alert-channel-type', 'alert-channel-url', 'alert-channel-token', 'alert-channel-chat-field',
    'alert-channel-chat-id', 'alert-channel-template', 'alert-channel-form-events',
    'alert-channel-enabled', 'alert-channel-save', 'alert-channel-cancel',
    'alert-channel-list', 'alert-routes-save', 'alert-routes-list', 'alert-routes-status',
  ]) assert.ok(html.includes(`id="${id}"`), `missing element id ${id}`);
  assert.ok(html.includes('data-zh="告警渠道"'));
  assert.ok(html.includes('data-en="Alert channels"'));
  assert.ok(html.includes('data-zh="事件路由"'));
  assert.ok(html.includes('data-en="Event routing"'));
  assert.ok(html.includes('data-ph-zh'));
  assert.ok(html.includes('data-ph-en'));
  assert.ok(html.includes('{{title}}'));
  assert.ok(html.includes('alert-channel-form'));
  assert.equal(html.includes('<script'), false);
});
