import type { HostSystemInfo } from '../../../../src/shared/host-contracts';
import type { OsIconBrands } from './os-icon-data';

const TILE_COLORS: Record<string, string> = {
  darwin: '656B73',
  fedora: '3977A8',
  linux: '9A7800',
  opensuse: '4F861C',
  'opensuse-leap': '4F861C',
  'opensuse-tumbleweed': '4F861C',
  rocky: '087E5D',
};

let systemIcons: OsIconBrands | null = null;
let systemIconsLoading: Promise<void> | null = null;

export function hasSystemIcons(): boolean {
  return systemIcons !== null;
}

export function loadSystemIcons(): Promise<void> {
  if (systemIcons) return Promise.resolve();
  systemIconsLoading ??= import('./os-icon-data').then(({ OS_ICON_BRANDS }) => {
    systemIcons = OS_ICON_BRANDS;
  });
  return systemIconsLoading;
}

export function systemIcon(system: HostSystemInfo | null, fallback: string): string {
  const brand = !systemIcons ? null
    : system?.family === 'linux' ? systemIcons.linux[system.distribution] ?? systemIcons.linux.linux
      : system?.family === 'darwin' ? systemIcons.darwin
        : system?.family === 'freebsd' ? systemIcons.freebsd
          : system?.family === 'windows' ? systemIcons.windows : null;
  if (!brand) return fallback;
  const colorKey = system?.family === 'linux' ? system.distribution || 'linux' : system?.family ?? '';
  const color = TILE_COLORS[colorKey] ?? brand.hex;
  return `<span class="host-os-tile" data-os="#${color}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${brand.path}"/></svg></span>`;
}

/**
 * 将 data-os 十六进制颜色经 CSSOM 设置到图标背景（CSSOM 不受 style-src 'self' 限制）。
 * 内联 style 属性会被 CSP 拦截，因此图标 HTML 只携带受控颜色数据，挂载后再写入背景色。
 */
export function applySystemIconColors(root: ParentNode): void {
  const tile = root.children[0] as HTMLElement | undefined;
  const color = tile?.dataset.os;
  if (color && /^#[\da-f]{6}$/i.test(color)) tile!.style.background = color;
}
