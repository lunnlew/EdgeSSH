import {
  MAX_SFTP_UPLOAD_SIZE, joinPath, splitWebkitRelativePath, numberValue,
  type LocalizedText,
} from './model';
import type { FolderUploadEntry } from './transfer-types';

const MAX_FOLDER_DEPTH = 64;
const MAX_FOLDER_ENTRIES = 10_000;

export interface FolderUploadPlan {
  rootName: string;
  remoteBase: string;
  directories: string[];
  files: FolderUploadEntry[];
  totalSize: number;
}

/**
 * 校验浏览器目录选择结果并构建远端目录/文件上传计划。
 * 纯计算：不触碰网络或 DOM，失败时抛出已本地化的错误消息。
 */
export function planFolderUpload(
  files: File[],
  cwd: string,
  localize: (copy: LocalizedText) => string,
): FolderUploadPlan {
  let rootName = '';
  let remoteBase = '';
  let totalSize = 0;
  const directoryDepths = new Map<string, number>();
  const entries: FolderUploadEntry[] = [];
  for (const file of files) {
    if (!file || typeof file.name !== 'string' || typeof file.size !== 'number' || typeof file.slice !== 'function') {
      throw new Error('Invalid folder entry');
    }
    const segments = splitWebkitRelativePath(file.webkitRelativePath || '');
    if (!rootName) {
      rootName = segments[0];
      remoteBase = joinPath(cwd, rootName);
    } else if (segments[0] !== rootName) {
      throw new Error('All files must belong to the same folder');
    }
    const size = numberValue(file.size);
    if (size === null || size > MAX_SFTP_UPLOAD_SIZE) {
      throw new Error(localize({ zh: '上传文件不能超过 2 GiB。', en: 'Uploads cannot exceed 2 GiB.' }));
    }
    totalSize += size;
    if (totalSize > MAX_SFTP_UPLOAD_SIZE) {
      throw new Error(localize({ zh: '目录上传总大小不能超过 2 GiB。', en: 'A folder upload cannot exceed 2 GiB in total.' }));
    }
    const directorySegments = segments.slice(1, -1);
    if (directorySegments.length > MAX_FOLDER_DEPTH) {
      throw new Error(localize({ zh: '目录层级超过 64 层，无法上传。', en: 'The folder tree is too deep to upload (maximum 64 levels).' }));
    }
    directoryDepths.set(remoteBase, 0);
    let parent = remoteBase;
    for (let depth = 1; depth <= directorySegments.length; depth++) {
      parent = joinPath(parent, directorySegments[depth - 1]);
      if (!directoryDepths.has(parent)) directoryDepths.set(parent, depth);
    }
    entries.push({
      file,
      relative: segments.slice(1).join('/'),
      remotePath: joinPath(parent, segments[segments.length - 1]),
      size,
    });
  }
  const entryCount = entries.length + Math.max(0, directoryDepths.size - 1);
  if (entryCount > MAX_FOLDER_ENTRIES) {
    throw new Error(localize({ zh: '目录项超过 10000 个，拒绝上传。', en: 'The folder contains more than 10000 entries; refusing to upload.' }));
  }
  const directories = [...directoryDepths.entries()]
    .sort(([leftPath, leftDepth], [rightPath, rightDepth]) => leftDepth - rightDepth || (leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0))
    .map(([path]) => path);
  entries.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
  return { rootName, remoteBase, directories, files: entries, totalSize };
}
