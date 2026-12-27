import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOWNLOAD_REQUEST_ID_PATTERN, downloadContentDisposition } from '../src/backend/download-response.ts';

test('downloadContentDisposition 输出安全 ASCII 回退与 RFC 5987 UTF-8 文件名', () => {
  assert.equal(
    downloadContentDisposition('report.pdf'),
    'attachment; filename="report.pdf"; filename*=UTF-8\'\'report.pdf',
  );
  const chinese = downloadContentDisposition('报告 2026.zip');
  assert.match(chinese, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
  assert.ok(chinese.includes(encodeURIComponent('报告 2026.zip')));
  assert.ok(chinese.endsWith('filename*=UTF-8\'\'%E6%8A%A5%E5%91%8A%202026.zip'));
});

test('downloadContentDisposition 清理换行、引号、反斜杠与过长的文件名', () => {
  const tricky = downloadContentDisposition('a\r\n"b"\\c;d.txt');
  assert.ok(!/[\r\n]/.test(tricky));
  assert.equal(/filename="([^"]*)"/.exec(tricky)?.[1], 'a___b__c;d.txt');
  assert.ok(tricky.endsWith('filename*=UTF-8\'\'a%0D%0A%22b%22%5Cc%3Bd.txt'));
  const long = downloadContentDisposition(`${'x'.repeat(300)}.txt`);
  const fallback = /filename="([^"]*)"/.exec(long)?.[1] ?? '';
  assert.equal(fallback.length, 150);
  assert.equal(/filename="([^"]*)"/.exec(downloadContentDisposition(''))?.[1], 'download');
});

test('DOWNLOAD_REQUEST_ID_PATTERN 仅接受有限字符集与长度', () => {
  for (const value of ['req-1', 'a.b_c:d', 'A'.repeat(64)]) assert.ok(DOWNLOAD_REQUEST_ID_PATTERN.test(value));
  for (const value of ['', 'bad id', '中文', 'a/b', 'x'.repeat(65)]) assert.equal(DOWNLOAD_REQUEST_ID_PATTERN.test(value), false);
});
