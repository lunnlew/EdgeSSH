import { countryFlag } from '../../shared/country-flag';
import { hostIdentityLabel } from '../../shared/host-identity';
import { bilingual, getLanguage } from '../../shared/i18n.ts';
import { jumpHopCount } from '../../shared/cloud-api';
import type { SavedProfile } from '../hosts/store';
import type { ConnectionFormElements } from './connection-form-types';

/** 渲染连接历史卡片：国旗、主机名称、地址、跳数与最后连接时间。 */
export function renderProfileList(
  ui: Pick<ConnectionFormElements, 'profileList' | 'profileCount' | 'profileId'>,
  profiles: SavedProfile[],
): void {
  ui.profileList.replaceChildren();
  ui.profileCount.textContent = String(profiles.length);
  if (profiles.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-list';
    empty.textContent = bilingual('暂无历史记录', 'No connection history yet.');
    ui.profileList.append(empty);
    return;
  }

  for (const profile of profiles) {
    const card = document.createElement('div');
    card.className = `profile-card${profile.id === ui.profileId.value ? ' active' : ''}`;

    const main = document.createElement('button');
    main.className = 'profile-main';
    main.type = 'button';
    main.dataset.profileId = profile.id;
    // 与首页主机列表保持一致：图标用地区（国旗），并在 user@host:port 上方显示主机名称。
    const region = document.createElement('span');
    region.className = 'profile-avatar region';
    if (profile.location?.countryCode) {
      region.append(countryFlag(profile.location.countryCode));
      const place = profile.location.city || profile.location.region || profile.location.country;
      region.setAttribute('role', 'img');
      region.setAttribute('aria-label', [place, profile.location.country].filter(Boolean).join(' · '));
      region.title = [place, profile.location.region, profile.location.ip].filter(Boolean).join(' · ');
    } else {
      region.classList.add('unknown');
      region.textContent = '🌐';
      region.setAttribute('role', 'img');
      region.setAttribute('aria-label', bilingual('位置未知', 'Location unknown'));
      region.title = bilingual('位置未知', 'Location unknown');
    }
    const copy = document.createElement('span');
    copy.className = 'profile-copy';
    const label = hostIdentityLabel(profile.host, profile.port, profile.username);
    const displayName = profile.name?.trim() || label;
    const name = document.createElement('strong');
    name.className = 'profile-name';
    name.textContent = displayName;
    name.title = displayName;
    const address = document.createElement('span');
    address.className = 'profile-address';
    const jumpCount = jumpHopCount(profile.jump);
    address.textContent = jumpCount ? bilingual(`${label} · 经 ${jumpCount} 跳`, `${label} · via ${jumpCount} hop(s)`) : label;
    address.title = jumpCount ? bilingual(`经 ${jumpCount} 跳 · ${label}`, `via ${jumpCount} hop(s) · ${label}`) : label;
    const lastConnected = document.createElement('time');
    const connectedAt = new Date(Math.min(profile.updatedAt, Date.now()));
    lastConnected.dateTime = connectedAt.toISOString();
    const formattedTime = new Intl.DateTimeFormat(getLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(connectedAt);
    lastConnected.textContent = bilingual(`最后连接：${formattedTime}`, `Last connected: ${formattedTime}`);
    copy.append(name, address, lastConnected);
    main.append(region, copy);

    const remove = document.createElement('button');
    remove.className = 'profile-delete';
    remove.type = 'button';
    remove.dataset.deleteProfile = profile.id;
    remove.setAttribute('aria-label', bilingual(`删除 ${displayName}`, `Delete ${displayName}`));
    remove.textContent = '\u00d7';
    card.append(main, remove);
    ui.profileList.append(card);
  }
}
