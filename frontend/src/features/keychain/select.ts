import type { KeychainKey } from '../../shared/cloud-api';

export function fillKeychainSelect(select: HTMLSelectElement, keys: KeychainKey[], selected = select.value): void {
  select.replaceChildren(new Option('选择密钥', ''));
  for (const key of keys) select.add(new Option(`${key.name} · ${key.publicKey.split(' ')[0]}`, key.id));
  if (selected && !keys.some((key) => key.id === selected)) select.add(new Option('密钥不可用，请重新选择', selected));
  select.value = selected;
}
