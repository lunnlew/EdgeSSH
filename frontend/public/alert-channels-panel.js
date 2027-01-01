/**
 * C7 告警渠道面板（独立 ES 模块，位于 public/ 以保持 /ops 懒加载 chunk 与总 bundle 预算不变）。
 * 纯校验/路由/文案函数同时导出供 Node 单测直接导入；DOM 逻辑仅在 createAlertChannelsPanel 中执行。
 */

export const ALERT_CHANNEL_TYPES = ['generic', 'feishu', 'slack', 'discord', 'telegram'];
export const ALERT_EVENT_TYPES = [
  'host_offline', 'host_recovered', 'host_health_degraded', 'cert_expiring',
  'cert_expired', 'cron_alert', 'scheduled_batch_failed', 'scheduled_batch_success',
];
export const MAX_ALERT_CHANNELS = 10;
export const ALERT_CHANNEL_NAME_MAX = 80;
export const ALERT_CHANNEL_TEMPLATE_MAX = 2000;

export const ALERT_EVENT_LABELS = {
  host_offline: ['主机离线', 'Host offline'],
  host_recovered: ['主机恢复在线', 'Host recovered'],
  host_health_degraded: ['主机健康降级', 'Host health degraded'],
  cert_expiring: ['证书临期', 'Certificate expiring'],
  cert_expired: ['证书过期', 'Certificate expired'],
  cron_alert: ['定时巡检告警', 'Cron alert'],
  scheduled_batch_failed: ['定时批量失败', 'Scheduled batch failed'],
  scheduled_batch_success: ['定时批量成功', 'Scheduled batch success'],
};

export const ALERT_CHANNEL_TYPE_LABELS = {
  generic: ['通用 Webhook', 'Generic webhook'],
  feishu: ['飞书', 'Feishu'],
  slack: ['Slack', 'Slack'],
  discord: ['Discord', 'Discord'],
  telegram: ['Telegram', 'Telegram'],
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function emptyAlertChannelForm() {
  return {
    name: '', type: 'generic', url: '', token: '', clearToken: false,
    chatId: '', enabled: true, events: [], template: '',
  };
}

export function formFromChannel(channel) {
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    // 敏感字段留空表示保持不变；界面只显示掩码。
    url: '',
    token: '',
    clearToken: false,
    chatId: channel.chatId ?? '',
    enabled: channel.enabled,
    events: [...(channel.events ?? [])],
    template: channel.template ?? '',
  };
}

export function validateAlertChannelForm(form, editing) {
  const name = form.name.trim();
  if (!name) return ['请输入渠道名称。', 'Enter a channel name.'];
  if (name.length > ALERT_CHANNEL_NAME_MAX || CONTROL_CHARS.test(name)) {
    return [`渠道名称需为 1–${ALERT_CHANNEL_NAME_MAX} 个可见字符。`, `Channel name must be 1–${ALERT_CHANNEL_NAME_MAX} visible characters.`];
  }
  if (!ALERT_CHANNEL_TYPES.includes(form.type)) {
    return ['不支持的告警渠道类型。', 'Unsupported alert channel type.'];
  }
  const url = form.url.trim();
  if (!editing && !url) return ['请输入 Webhook 地址。', 'Enter a webhook URL.'];
  if (url) {
    if (url.length > 2048 || /\s/.test(url) || CONTROL_CHARS.test(url)) {
      return ['Webhook 地址格式无效。', 'Invalid webhook URL.'];
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return ['Webhook 地址格式无效。', 'Invalid webhook URL.'];
    }
    if (parsed.protocol !== 'https:') return ['Webhook 地址必须使用 https://。', 'Webhook URL must use https://.'];
    if (parsed.username || parsed.password) {
      return ['Webhook 地址不能包含用户名或密码。', 'Webhook URL must not include a username or password.'];
    }
  }
  if (form.token.length > 512 || CONTROL_CHARS.test(form.token)) {
    return ['令牌格式无效。', 'Invalid token format.'];
  }
  if (form.type === 'telegram') {
    const chatId = form.chatId.trim();
    if (!/^(@[A-Za-z0-9_]{5,64}|-?\d{1,20})$/.test(chatId)) {
      return ['Telegram 渠道需要有效的 chat_id。', 'Telegram channels require a valid chat_id.'];
    }
  }
  if (form.template.length > ALERT_CHANNEL_TEMPLATE_MAX) {
    return [`消息模板不能超过 ${ALERT_CHANNEL_TEMPLATE_MAX} 个字符。`, `Message template must not exceed ${ALERT_CHANNEL_TEMPLATE_MAX} characters.`];
  }
  return null;
}

/** 构造创建/更新请求体：编辑时 URL/令牌留空则省略字段，由服务端保持原值。 */
export function buildAlertChannelPayload(form, editing) {
  const payload = {
    name: form.name.trim(),
    type: form.type,
    chatId: form.chatId.trim(),
    template: form.template.trim(),
    enabled: form.enabled,
    events: [...form.events],
  };
  const url = form.url.trim();
  if (url || !editing) payload.url = url;
  const token = form.token.trim();
  if (token) payload.token = token;
  if (form.clearToken) payload.clearToken = true;
  return payload;
}

export function toggleEventSelection(events, event, selected) {
  const next = events.filter((item) => item !== event);
  if (selected && ALERT_EVENT_TYPES.includes(event)) next.push(event);
  return ALERT_EVENT_TYPES.filter((item) => next.includes(item));
}

export function emptyRoutesMap() {
  return Object.fromEntries(ALERT_EVENT_TYPES.map((event) => [event, []]));
}

export function normalizeRoutesMap(input) {
  const routes = emptyRoutesMap();
  if (!input) return routes;
  for (const event of ALERT_EVENT_TYPES) {
    const value = input[event];
    if (!Array.isArray(value)) continue;
    routes[event] = value.filter((id) => typeof id === 'string');
  }
  return routes;
}

export function setRouteAssignment(routes, event, channelId, assigned) {
  const next = emptyRoutesMap();
  for (const key of ALERT_EVENT_TYPES) {
    const ids = [...(routes[key] ?? [])];
    if (key === event) {
      const filtered = ids.filter((id) => id !== channelId);
      if (assigned && !filtered.includes(channelId)) filtered.push(channelId);
      next[key] = filtered;
    } else {
      next[key] = ids;
    }
  }
  return next;
}

export function eventLabel(event, language = 'zh-CN') {
  const [zh, en] = ALERT_EVENT_LABELS[event] ?? [event, event];
  return language === 'zh-CN' ? zh : en;
}

export function channelTypeLabel(type, language = 'zh-CN') {
  const [zh, en] = ALERT_CHANNEL_TYPE_LABELS[type] ?? [type, type];
  return language === 'zh-CN' ? zh : en;
}

export function formatChannelEvents(events, language = 'zh-CN') {
  if (!events.length) return language === 'zh-CN' ? '未路由任何事件' : 'No events routed';
  return events.map((event) => eventLabel(event, language)).join(language === 'zh-CN' ? '、' : ', ');
}

export function formatLastTest(lastResult, lastTestAt, language = 'zh-CN') {
  if (!lastTestAt) return language === 'zh-CN' ? '尚未测试' : 'Not tested yet';
  let time = String(lastTestAt);
  try {
    time = new Date(lastTestAt).toLocaleString(language === 'zh-CN' ? 'zh-CN' : 'en-US');
  } catch { /* keep timestamp */ }
  if (lastResult === 'ok') return language === 'zh-CN' ? `测试成功 · ${time}` : `Test succeeded · ${time}`;
  const detail = lastResult || (language === 'zh-CN' ? '未知错误' : 'unknown error');
  return language === 'zh-CN' ? `测试失败（${detail}）· ${time}` : `Test failed (${detail}) · ${time}`;
}

export function maskedUrlPlaceholder(channel, language = 'zh-CN') {
  return language === 'zh-CN'
    ? `当前：${channel.maskedUrl}（留空保持不变）`
    : `Current: ${channel.maskedUrl} (leave blank to keep)`;
}

export function tokenPlaceholder(channel, language = 'zh-CN') {
  if (!channel.hasToken) {
    return language === 'zh-CN' ? '未配置令牌（可选）' : 'No token configured (optional)';
  }
  return language === 'zh-CN' ? '已配置令牌（留空保持不变）' : 'Token configured (leave blank to keep)';
}

/** 静态模板：使用 data-zh/data-en 与 data-ph-zh/data-ph-en，切换语言时统一更新。 */
export function alertChannelsTemplate() {
  return `
    <div class="ops-section-heading">
      <div>
        <h2 id="alert-channels-heading" data-zh="告警渠道" data-en="Alert channels">告警渠道</h2>
        <p class="alert-channels-hint" data-zh="按账户配置 Webhook / 飞书 / Slack / Discord / Telegram 渠道并按事件类型路由；未命中启用 UI 渠道时回退现有环境变量配置。" data-en="Configure per-account webhook, Feishu, Slack, Discord, or Telegram channels and route them by event type; falls back to existing environment settings when no enabled UI channel matches.">按账户配置 Webhook / 飞书 / Slack / Discord / Telegram 渠道并按事件类型路由；未命中启用 UI 渠道时回退现有环境变量配置。</p>
      </div>
      <div class="alert-channels-actions">
        <button type="button" class="home-button" id="alert-channels-refresh" data-zh="刷新 ↻" data-en="Refresh ↻">刷新 ↻</button>
        <button type="button" class="home-button alert-channels-primary" id="alert-channels-new" data-zh="新建渠道 +" data-en="New channel +">新建渠道 +</button>
      </div>
    </div>
    <p class="ops-status" id="alert-channels-status" role="status"></p>
    <form class="alert-channel-form" id="alert-channel-form" hidden novalidate>
      <h3 id="alert-channel-form-title" data-zh="新建告警渠道" data-en="New alert channel">新建告警渠道</h3>
      <div class="alert-channel-grid">
        <label class="alert-channel-field">
          <span data-zh="渠道名称" data-en="Channel name">渠道名称</span>
          <input type="text" id="alert-channel-name" maxlength="80" autocomplete="off" data-ph-zh="例如：运维告警群" data-ph-en="e.g. Ops alerts">
        </label>
        <label class="alert-channel-field">
          <span data-zh="渠道类型" data-en="Channel type">渠道类型</span>
          <select id="alert-channel-type"></select>
        </label>
        <label class="alert-channel-field alert-channel-field-wide">
          <span data-zh="Webhook 地址（仅 https://）" data-en="Webhook URL (https:// only)">Webhook 地址（仅 https://）</span>
          <input type="url" id="alert-channel-url" maxlength="2048" autocomplete="off" placeholder="https://hooks.example.com/...">
        </label>
        <label class="alert-channel-field">
          <span data-zh="令牌（可选，仅 generic 以 Bearer 发送）" data-en="Token (optional, Bearer for generic)">令牌（可选，仅 generic 以 Bearer 发送）</span>
          <input type="password" id="alert-channel-token" maxlength="512" autocomplete="new-password" data-ph-zh="令牌" data-ph-en="Token">
        </label>
        <label class="alert-channel-field" id="alert-channel-chat-field" hidden>
          <span data-zh="Telegram chat_id" data-en="Telegram chat_id">Telegram chat_id</span>
          <input type="text" id="alert-channel-chat-id" maxlength="128" autocomplete="off" placeholder="-1001234567890 或 @channel" data-ph-zh="-1001234567890 或 @channel" data-ph-en="-1001234567890 or @channel">
        </label>
        <label class="alert-channel-field alert-channel-field-wide">
          <span data-zh="消息模板（可选，支持 {{title}}/{{body}}/{{time}}/{{counts}}）" data-en="Message template (optional, supports {{title}}/{{body}}/{{time}}/{{counts}})">消息模板（可选，支持 {{title}}/{{body}}/{{time}}/{{counts}}）</span>
          <textarea id="alert-channel-template" rows="2" maxlength="2000" data-ph-zh="{{title}}\n{{body}}" data-ph-en="{{title}}\n{{body}}"></textarea>
        </label>
      </div>
      <div class="alert-channel-events">
        <span data-zh="路由事件" data-en="Routed events">路由事件</span>
        <div id="alert-channel-form-events" class="alert-channel-event-options"></div>
      </div>
      <label class="alert-channel-enabled">
        <input type="checkbox" id="alert-channel-enabled" checked>
        <span data-zh="启用此渠道" data-en="Enable this channel">启用此渠道</span>
      </label>
      <p class="alert-channel-form-error" id="alert-channel-form-error" role="alert"></p>
      <div class="alert-channel-form-actions">
        <button type="submit" class="home-button" id="alert-channel-save" data-zh="保存" data-en="Save">保存</button>
        <button type="button" class="home-button" id="alert-channel-cancel" data-zh="取消" data-en="Cancel">取消</button>
      </div>
    </form>
    <div class="alert-channel-list" id="alert-channel-list"></div>
    <div class="alert-channels-routes">
      <div class="ops-subheading alert-routes-heading">
        <h3 data-zh="事件路由" data-en="Event routing">事件路由</h3>
        <button type="button" class="home-button" id="alert-routes-save" data-zh="保存路由" data-en="Save routing">保存路由</button>
      </div>
      <p class="ops-flagged" data-zh="勾选每个事件需要发送的渠道；已禁用的渠道保留路由但不会发送。" data-en="Select the channels for each event; disabled channels keep their routes but are not sent to.">勾选每个事件需要发送的渠道；已禁用的渠道保留路由但不会发送。</p>
      <div id="alert-routes-list" class="alert-routes-grid"></div>
      <p class="alert-routes-status" id="alert-routes-status" role="status"></p>
    </div>`;
}
function panelLanguage() {
  return document.documentElement.lang === 'en' ? 'en' : 'zh-CN';
}

function L(zh, en) {
  return panelLanguage() === 'zh-CN' ? zh : en;
}

function localizeElement(element, zh, en) {
  element.dataset.zh = zh;
  element.dataset.en = en;
  element.textContent = L(zh, en);
  return element;
}

function localizeTree(root) {
  for (const node of root.querySelectorAll('[data-zh][data-en]')) {
    node.textContent = L(node.dataset.zh, node.dataset.en);
  }
  for (const node of root.querySelectorAll('[data-ph-zh][data-ph-en]')) {
    node.placeholder = L(node.dataset.phZh, node.dataset.phEn);
  }
}

/** 创建挂载在 #ops-alert-channels 的告警渠道面板；api 回调由 /ops 页面注入（复用 cloud-api 的 step-up 处理）。 */
export function createAlertChannelsPanel(root, api) {
  root.innerHTML = alertChannelsTemplate();
  localizeTree(root);

  const statusEl = root.querySelector('#alert-channels-status');
  const form = root.querySelector('#alert-channel-form');
  const formTitle = root.querySelector('#alert-channel-form-title');
  const nameInput = root.querySelector('#alert-channel-name');
  const typeSelect = root.querySelector('#alert-channel-type');
  const urlInput = root.querySelector('#alert-channel-url');
  const tokenInput = root.querySelector('#alert-channel-token');
  const chatField = root.querySelector('#alert-channel-chat-field');
  const chatIdInput = root.querySelector('#alert-channel-chat-id');
  const templateInput = root.querySelector('#alert-channel-template');
  const enabledInput = root.querySelector('#alert-channel-enabled');
  const formEvents = root.querySelector('#alert-channel-form-events');
  const formError = root.querySelector('#alert-channel-form-error');
  const saveButton = root.querySelector('#alert-channel-save');
  const listEl = root.querySelector('#alert-channel-list');
  const routesList = root.querySelector('#alert-routes-list');
  const routesStatus = root.querySelector('#alert-routes-status');

  let channels = [];
  let routes = emptyRoutesMap();
  let formState = emptyAlertChannelForm();
  let editingId = null;
  let editingChannel = null;
  let loadToken = 0;
  let busy = false;

  const renderTypeOptions = () => {
    const language = panelLanguage();
    typeSelect.replaceChildren(...ALERT_CHANNEL_TYPES.map((type) => {
      const option = document.createElement('option');
      option.value = type;
      option.textContent = channelTypeLabel(type, language);
      return option;
    }));
  };

  const setStatus = (zh, en) => { localizeElement(statusEl, zh, en); };
  const setRoutesStatus = (zh, en) => { localizeElement(routesStatus, zh, en); };

  const errorText = (error, fallbackZh, fallbackEn) => {
    const message = error instanceof Error && error.message ? error.message : '';
    if (!message) return L(fallbackZh, fallbackEn);
    if (panelLanguage() === 'zh-CN') return message;
    return /[\u3400-\u9fff]/.test(message) ? fallbackEn : message;
  };

  const renderList = () => {
    const language = panelLanguage();
    if (!channels.length) {
      const empty = document.createElement('p');
      empty.className = 'ops-empty';
      localizeElement(
        empty,
        '尚未配置告警渠道。未配置时，离线/证书/巡检/定时批量告警继续使用现有 HOST_HEALTH_WEBHOOK_* / CRON_WEBHOOK_* 环境变量配置。',
        'No alert channels configured yet. Until configured, host health, certificate, cron, and scheduled batch alerts keep using the existing HOST_HEALTH_WEBHOOK_* / CRON_WEBHOOK_* environment settings.',
      );
      listEl.replaceChildren(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const channel of channels) {
      const card = document.createElement('article');
      card.className = 'alert-channel-card ops-cron-card';
      card.dataset.channelId = channel.id;
      if (!channel.enabled) card.classList.add('is-disabled');
      const head = document.createElement('div');
      head.className = 'alert-channel-card-head ops-cron-head';
      const title = document.createElement('div');
      title.className = 'alert-channel-card-title ops-cron-title';
      const name = document.createElement('strong');
      name.textContent = channel.name;
      const meta = document.createElement('small');
      const tokenHint = channel.hasToken ? (language === 'zh-CN' ? ' · 已配置令牌' : ' · token configured') : '';
      meta.textContent = `${channelTypeLabel(channel.type, language)} · ${channel.maskedUrl}${tokenHint}`;
      title.append(name, meta);
      head.append(title);
      const badge = document.createElement('span');
      badge.className = `ops-cron-status ${channel.enabled ? 'is-ok' : 'is-idle'}`;
      const badgePair = channel.enabled ? ['已启用', 'Enabled'] : ['已禁用', 'Disabled'];
      localizeElement(badge, badgePair[0], badgePair[1]);
      head.append(badge);

      const events = document.createElement('p');
      events.className = 'alert-channel-card-events ops-cron-body';
      events.textContent = `${language === 'zh-CN' ? '路由事件：' : 'Routed events: '}${formatChannelEvents(channel.events, language)}`;

      const lastTest = document.createElement('p');
      lastTest.className = 'alert-channel-card-events ops-cron-body';
      lastTest.textContent = formatLastTest(channel.lastResult, channel.lastTestAt, language);

      const actions = document.createElement('div');
      actions.className = 'alert-channel-card-actions';
      const action = (actionName, zh, en, tone) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `home-button alert-channel-action${tone ? ` ${tone}` : ''}`;
        button.dataset.action = actionName;
        button.dataset.channelId = channel.id;
        if (tone === 'is-danger') button.style.color = 'var(--home-danger)';
        localizeElement(button, zh, en);
        actions.append(button);
      };
      action('edit', '编辑', 'Edit');
      action('test', '测试发送', 'Send test');
      if (channel.enabled) action('toggle', '禁用', 'Disable');
      else action('toggle', '启用', 'Enable');
      action('delete', '删除', 'Delete', 'is-danger');
      card.append(head, events, lastTest, actions);
      fragment.append(card);
    }
    listEl.replaceChildren(fragment);
  };

  const renderRoutes = () => {
    if (!channels.length) {
      const empty = document.createElement('p');
      empty.className = 'ops-empty';
      localizeElement(empty, '创建渠道后可为每类事件勾选接收渠道。', 'Create a channel to select which channels receive each event.');
      routesList.replaceChildren(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const event of ALERT_EVENT_TYPES) {
      const row = document.createElement('div');
      row.className = 'alert-route-row';
      row.dataset.event = event;
      const label = document.createElement('strong');
      const [zh, en] = ALERT_EVENT_LABELS[event];
      localizeElement(label, zh, en);
      row.append(label);
      const options = document.createElement('div');
      options.className = 'alert-route-options';
      for (const channel of channels) {
        const item = document.createElement('label');
        item.className = 'alert-route-option';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.routeEvent = event;
        input.dataset.routeChannel = channel.id;
        input.checked = (routes[event] ?? []).includes(channel.id);
        const text = document.createElement('span');
        text.textContent = channel.enabled ? channel.name : `${channel.name}${L('（已禁用）', ' (disabled)')}`;
        item.append(input, text);
        options.append(item);
      }
      row.append(options);
      fragment.append(row);
    }
    routesList.replaceChildren(fragment);
  };

  const renderFormEvents = () => {
    const fragment = document.createDocumentFragment();
    for (const event of ALERT_EVENT_TYPES) {
      const item = document.createElement('label');
      item.className = 'alert-event-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.formEvent = event;
      input.checked = formState.events.includes(event);
      const text = document.createElement('span');
      const [zh, en] = ALERT_EVENT_LABELS[event];
      localizeElement(text, zh, en);
      item.append(input, text);
      fragment.append(item);
    }
    formEvents.replaceChildren(fragment);
  };

  const syncChatField = () => { chatField.hidden = typeSelect.value !== 'telegram'; };

  const updateSecretPlaceholders = () => {
    if (editingChannel) {
      urlInput.placeholder = maskedUrlPlaceholder(editingChannel, panelLanguage());
      tokenInput.placeholder = tokenPlaceholder(editingChannel, panelLanguage());
    } else {
      urlInput.placeholder = 'https://hooks.example.com/...';
      tokenInput.placeholder = L('令牌（可选）', 'Token (optional)');
    }
  };

  const openForm = (channel) => {
    editingId = channel?.id ?? null;
    editingChannel = channel;
    formState = channel ? formFromChannel(channel) : emptyAlertChannelForm();
    const formTitlePair = channel ? ['编辑告警渠道', 'Edit alert channel'] : ['新建告警渠道', 'New alert channel'];
    localizeElement(formTitle, formTitlePair[0], formTitlePair[1]);
    nameInput.value = formState.name;
    typeSelect.value = formState.type;
    urlInput.value = '';
    tokenInput.value = '';
    chatIdInput.value = formState.chatId;
    templateInput.value = formState.template;
    enabledInput.checked = formState.enabled;
    updateSecretPlaceholders();
    formError.textContent = '';
    syncChatField();
    renderFormEvents();
    form.hidden = false;
    nameInput.focus();
  };

  const closeForm = () => {
    editingId = null;
    editingChannel = null;
    form.hidden = true;
    formError.textContent = '';
    formState = emptyAlertChannelForm();
  };

  const load = async () => {
    const token = ++loadToken;
    setStatus('正在加载告警渠道…', 'Loading alert channels…');
    try {
      const [channelsResponse, routesResponse] = await Promise.all([api.list(), api.getRoutes()]);
      if (token !== loadToken || root.hidden) return;
      channels = channelsResponse.channels ?? [];
      routes = normalizeRoutesMap(routesResponse.routes);
      renderList();
      renderRoutes();
      setStatus('', '');
    } catch (error) {
      if (token !== loadToken) return;
      const message = error instanceof Error && error.message ? error.message : L('告警渠道加载失败，请稍后重试。', 'Failed to load alert channels. Please try again.');
      localizeElement(statusEl, message, 'Failed to load alert channels. Please try again.');
    }
  };

  const saveForm = async () => {
    if (busy) return;
    const state = {
      ...formState,
      name: nameInput.value,
      type: typeSelect.value,
      url: urlInput.value,
      token: tokenInput.value,
      chatId: chatIdInput.value,
      template: templateInput.value,
      enabled: enabledInput.checked,
    };
    const editing = Boolean(editingId);
    const error = validateAlertChannelForm(state, editing);
    if (error) {
      formError.textContent = L(error[0], error[1]);
      return;
    }
    const payload = buildAlertChannelPayload(state, editing);
    busy = true;
    saveButton.disabled = true;
    try {
      if (editingId) await api.update(editingId, payload);
      else await api.create(payload);
      closeForm();
      await load();
      const savedPair = editing ? ['告警渠道已更新。', 'Alert channel updated.'] : ['告警渠道已创建。', 'Alert channel created.'];
      setStatus(savedPair[0], savedPair[1]);
    } catch (saveError) {
      formError.textContent = errorText(saveError, '保存告警渠道失败。', 'Failed to save alert channel.');
    } finally {
      busy = false;
      saveButton.disabled = false;
    }
  };

  const testChannel = async (channel) => {
    if (busy) return;
    busy = true;
    setStatus(`正在向「${channel.name}」发送测试消息…`, `Sending test message to "${channel.name}"…`);
    try {
      const result = await api.test(channel.id);
      await load();
      if (result.sent) {
        localizeElement(statusEl, `测试消息已发送（尝试 ${result.attempts} 次）。`, `Test message sent (${result.attempts} attempt(s)).`);
      } else {
        localizeElement(statusEl, `测试发送失败：${result.result}。`, `Test send failed: ${result.result}.`);
      }
    } catch (testError) {
      localizeElement(statusEl, errorText(testError, '测试发送失败。', 'Test send failed.'), errorText(testError, '测试发送失败。', 'Test send failed.'));
    } finally {
      busy = false;
    }
  };

  const toggleChannel = async (channel) => {
    if (busy) return;
    busy = true;
    try {
      await api.update(channel.id, { enabled: !channel.enabled });
      await load();
      if (channel.enabled) setStatus('告警渠道已禁用。', 'Alert channel disabled.');
      else setStatus('告警渠道已启用。', 'Alert channel enabled.');
    } catch (toggleError) {
      const message = errorText(toggleError, '更新告警渠道失败。', 'Failed to update alert channel.');
      localizeElement(statusEl, message, message);
    } finally {
      busy = false;
    }
  };

  const deleteChannel = async (channel) => {
    if (busy) return;
    if (!window.confirm(L(`确定删除告警渠道「${channel.name}」？`, `Delete alert channel "${channel.name}"?`))) return;
    busy = true;
    try {
      await api.remove(channel.id);
      if (editingId === channel.id) closeForm();
      await load();
      setStatus('告警渠道已删除。', 'Alert channel deleted.');
    } catch (deleteError) {
      const message = errorText(deleteError, '删除告警渠道失败。', 'Failed to delete alert channel.');
      localizeElement(statusEl, message, message);
    } finally {
      busy = false;
    }
  };

  const saveRoutes = async () => {
    if (busy) return;
    busy = true;
    try {
      const response = await api.saveRoutes(routes);
      routes = normalizeRoutesMap(response.routes);
      renderRoutes();
      setRoutesStatus('事件路由已保存。', 'Event routing saved.');
    } catch (routeError) {
      const message = errorText(routeError, '保存事件路由失败。', 'Failed to save event routing.');
      localizeElement(routesStatus, message, message);
    } finally {
      busy = false;
    }
  };

  root.querySelector('#alert-channels-refresh')?.addEventListener('click', () => { void load(); });
  root.querySelector('#alert-channels-new')?.addEventListener('click', () => { openForm(null); });
  root.querySelector('#alert-channel-cancel')?.addEventListener('click', () => { closeForm(); });
  root.querySelector('#alert-routes-save')?.addEventListener('click', () => { void saveRoutes(); });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveForm();
  });
  typeSelect.addEventListener('change', () => { syncChatField(); });
  listEl.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button[data-action]');
    if (!button) return;
    const channel = channels.find((item) => item.id === button.dataset.channelId);
    if (!channel) return;
    const action = button.dataset.action;
    if (action === 'edit') openForm(channel);
    else if (action === 'test') void testChannel(channel);
    else if (action === 'toggle') void toggleChannel(channel);
    else if (action === 'delete') void deleteChannel(channel);
  });
  routesList.addEventListener('change', (event) => {
    const input = event.target;
    if (!input || input.type !== 'checkbox') return;
    const eventName = input.dataset.routeEvent;
    const channelId = input.dataset.routeChannel;
    if (!eventName || !channelId) return;
    routes = setRouteAssignment(routes, eventName, channelId, input.checked);
  });
  formEvents.addEventListener('change', (event) => {
    const input = event.target;
    if (!input || input.type !== 'checkbox') return;
    const eventName = input.dataset.formEvent;
    if (!eventName) return;
    formState.events = toggleEventSelection(formState.events, eventName, input.checked);
  });

  const languageObserver = new MutationObserver(() => {
    localizeTree(root);
    renderTypeOptions();
    typeSelect.value = formState.type || 'generic';
    renderList();
    renderRoutes();
    if (!form.hidden) {
      renderFormEvents();
      updateSecretPlaceholders();
    }
  });
  languageObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

  renderTypeOptions();

  return {
    show() {
      localizeTree(root);
      renderTypeOptions();
      typeSelect.value = formState.type || 'generic';
      void load();
    },
    clear() {
      loadToken += 1;
      channels = [];
      routes = emptyRoutesMap();
      closeForm();
      listEl.replaceChildren();
      routesList.replaceChildren();
      routesStatus.textContent = '';
      statusEl.textContent = '';
    },
    destroy() {
      languageObserver.disconnect();
    },
  };
}

// /ops 页面通过 <script type="module"> 原生加载本文件（不经 Vite 解析 public 动态 import），由此处注册全局入口。
if (typeof window !== 'undefined') {
  window.__ACP = { createAlertChannelsPanel };
}
