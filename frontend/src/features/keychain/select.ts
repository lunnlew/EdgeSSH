import type { KeychainKey } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';

export function fillKeychainSelect(select: HTMLSelectElement, keys: KeychainKey[], selected = select.value): void {
  select.replaceChildren(new Option(bilingual('选择密钥', "Select a key"), ''));
  for (const key of keys) select.add(new Option(`${key.name} · ${key.publicKey.split(' ')[0]}`, key.id));
  if (selected && !keys.some((key) => key.id === selected)) select.add(new Option(bilingual('密钥不可用，请重新选择', "Key unavailable. Select another one."), selected));
  select.value = selected;
}
