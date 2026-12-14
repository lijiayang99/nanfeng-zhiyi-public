import { MAX_TEXT_LENGTH } from '../../../packages/contracts/chat.ts';

// Match the trimmed payload, not the raw contents of the editable field.
// The server counts UTF-16 units. Reject unpaired surrogates even on older
// mobile browsers without String.prototype.isWellFormed.
export function textIssue(raw: string) {
  const text = raw.trim();
  const excess = text.length - MAX_TEXT_LENGTH;
  if (excess > 0) return '超出 ' + excess + ' 个字符，请缩短后发送';
  if (/[\u0000\ud800-\udfff]/u.test(text)) return '有不完整的字符，请修改后发送';
  return '';
}
