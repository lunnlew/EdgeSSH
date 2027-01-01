import { bilingual } from '../../shared/i18n.ts';
/** 文件传输在独立页与工作台间共享，离开或断开前的确认只依赖共享面板中的进度状态。 */
export function confirmFileTransferLeave(panel: HTMLElement): boolean {
  const progress = panel.querySelector<HTMLElement>('#file-manager-progress')!;
  return progress.hidden || confirm(bilingual('文件正在传输，离开或断开连接将取消传输。仍要继续吗？', "A file transfer is in progress. Leaving or disconnecting will cancel it. Continue?"));
}
