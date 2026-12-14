import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeExports, type ExportInput } from '../scripts/import/normalize.ts';
import { loadExports, previewExports, runPreview } from '../scripts/import/preview.ts';

const pair = { a: '测试甲', b: '测试乙' };
const day = 1_700_000_000_000;
const config = { source: 'wechat', conversationId: 'synthetic-conversation', participants: pair } as const;
const row = { sender: pair.a, type: 'text', conversationId: config.conversationId, timestamp: day, text: '合成正文' };
const json = (rows: unknown, options: Partial<ExportInput> = {}): ExportInput => {
  return { ...config, format: 'json', text: JSON.stringify(rows), ...options };
};

test('CSV 中文列、BOM、引号换行及两平台的原时间合并', () => {
  const csv: ExportInput = {
    ...config, format: 'csv', timezone: 'Asia/Shanghai',
    text: '\uFEFF会话ID,发送者,消息ID,发送时间,消息类型,内容\r\n'
      + 'synthetic-conversation,测试甲,common,2023-11-15 06:13:20,1,"合成，正文\r\n第二行""引号"""\r\n'
      + 'synthetic-conversation,测试乙,another,1700000000,文本,同秒在后\r\n',
  };
  const soul = json([
    { ...row, id: 'common', text: '合成，正文\r\n第二行"引号"' },
    { ...row, id: 'earlier', sender: pair.b, timestamp: day - 1, text: '更早' },
  ], { source: 'soul' });
  const { messages, report } = normalizeExports([csv, soul]);
  assert.deepEqual(messages.map(({ source, speakerId, sentAt, text, sourceMessageId }) =>
    [source, speakerId, sentAt, text, sourceMessageId]), [
    ['soul', 'b', day - 1, '更早', 'earlier'],
    ['wechat', 'a', day, '合成，正文\r\n第二行"引号"', 'common'],
    ['wechat', 'b', day, '同秒在后', 'another'],
    ['soul', 'a', day, '合成，正文\r\n第二行"引号"', 'common'],
  ]);
  assert.equal(messages[0].sourceConversationId, config.conversationId);
  assert.equal(report.totals.accepted, 4);
  assert.equal(report.totals.duplicates, 0);
});

test('同平台同会话相同原始 ID 去重，同秒无 ID 的两条保留，ID 冲突全部报出', () => {
  const same = { ...row, id: 'same' };
  const collision = { ...row, id: 'collision' };
  const secondConversationId = 'synthetic-other-conversation';
  const { messages, report } = normalizeExports([
    json([same, collision, collision, row]),
    json([row, same, { ...collision, text: '另一段合成正文' }]),
    json([{ ...same, conversationId: secondConversationId }], { conversationId: secondConversationId }),
  ]);
  assert.equal(messages.length, 4);
  assert.deepEqual(messages.map(message => [message.sourceConversationId, message.sourceMessageId]), [
    [config.conversationId, 'same'], [config.conversationId, null],
    [config.conversationId, null], [secondConversationId, 'same'],
  ]);
  const { rows, duplicates, accepted, withoutSourceId, skipped } = report.totals;
  assert.deepEqual([rows, duplicates, accepted, withoutSourceId, skipped.idConflict], [8, 1, 4, 2, 3]);
});

test('严格计数群聊、会话外、第三人、非文本和损坏行', () => {
  const rows = [
    row,
    { ...row, isGroup: true },
    { ...row, participants: [...Object.values(pair), '第三人'] },
    { ...row, conversationId: 'group@chatroom' },
    { ...row, conversationId: 'another-conversation' },
    { ...row, sender: '第三人' },
    { ...row, recipient: '第三人' },
    { ...row, type: 'image' },
    { ...row, type: undefined },
    { ...row, text: '   ' },
    { ...row, text: 'a'.repeat(2001) },
    { ...row, senderId: pair.b },
  ].map(value => JSON.stringify(value)).join('\n');
  const { report, messages } = normalizeExports([{ ...config, format: 'jsonl', text: rows + '\n{\n3\n' }]);
  assert.equal(messages.length, 1);
  assert.equal(report.totals.rows, 14);
  assert.deepEqual(report.totals.skipped, {
    malformed: 2, group: 3, otherConversation: 1, otherParticipant: 2, ambiguousFields: 1,
    nonText: 1, missingType: 1, invalidText: 1, oversizeText: 1, invalidTime: 0, ambiguousTime: 0, idConflict: 0,
  });
  assert.doesNotMatch(JSON.stringify(report), /测试甲|合成正文|synthetic-conversation/);
});

test('选定会话需要标识或明确范围，容器群聊属性不会被行数据覆盖', () => {
  const noConversation = { ...row, conversationId: undefined };
  const groupMetadata = {
    会话ID: config.conversationId, 会话类型: '群聊', messages: [{ ...row, conversationType: 'direct' }],
  };
  const scopedMetadata = { 会话ID: config.conversationId, messages: [noConversation] };
  const { report } = normalizeExports([
    json([noConversation]), json([noConversation], { assumeSingleConversation: true }),
    json(groupMetadata), json(scopedMetadata),
  ]);
  assert.equal(report.totals.accepted, 2);
  assert.equal(report.totals.skipped.otherConversation, 1);
  assert.equal(report.totals.skipped.group, 1);
  assert.throws(() => normalizeExports([json([row], { participants: { a: pair.a, b: pair.a } })]), /Invalid export mapping/);
});

test('自定义字段和内置敏感字段一起检查，群聊和第三人无法被映射覆盖', () => {
  const fields = { group: 'customGroup', recipient: 'customRecipient', sender: 'author' } as const;
  const candidate = { ...row, author: pair.a, customRecipient: pair.b, customGroup: false };
  const { messages, report } = normalizeExports([
    json({ isGroup: true, messages: [candidate] }, { fields }),
    json([
      { ...candidate, isGroup: true },
      { ...candidate, recipient: '第三人' },
      { ...candidate, sender: '第三人' },
      { ...candidate, customRecipient: undefined, recipient: '第三人' },
      { ...candidate, recipient: pair.b, isGroup: false },
    ], { fields }),
  ]);
  assert.equal(messages.length, 1);
  assert.equal(report.totals.skipped.group, 1);
  assert.equal(report.totals.skipped.ambiguousFields, 3);
  assert.equal(report.totals.skipped.otherParticipant, 1);
});

test('同一个平台会话的多个文件须保持两个身份映射一致', () => {
  const changed = { a: '第三人', b: pair.b };
  assert.throws(
    () => normalizeExports([json([row]), json([{ ...row, sender: changed.a }], { participants: changed })]),
    /Conflicting participant mappings/,
  );
  assert.throws(
    () => normalizeExports([json([row]), json([row], { participants: { a: pair.b, b: pair.a } })]),
    /Conflicting participant mappings/,
  );
  assert.equal(normalizeExports([json([row]), json([{ ...row, sender: changed.a }], {
    participants: changed, source: 'soul',
  })]).report.totals.accepted, 2);
});

test('跨时区保留原始毫秒，捕获夏令时歧义与无效日期', () => {
  const exportRows = [
    '2024-11-03 01:30:00', '2024-03-10 02:15:00', '2024-02-30T04:00:00Z',
    '03/12/2024 12:00:00', '2024-11-03T01:30:00.125-04:00', '2024-11-03T01:30:00.125-05:00',
    '2024-11-03 00:01:00', '2024/07/03 00:01',
    '2024-11-03 00:00:00+25:00', '2024-05-01T00:00:00-00:00',
  ].map(timestamp => ({ ...row, timestamp }));
  const { messages, report } = normalizeExports([
    json(exportRows, { timezone: 'America/New_York' }),
    json([{ ...row, timestamp: '2024-01-01 08:00:00' }], { timezone: '+0800' }),
    json([{ ...row, timestamp: '2024-01-01 08:00:00' }]),
  ]);
  assert.deepEqual(messages.map(message => new Date(message.sentAt).toISOString()), [
    '2024-01-01T00:00:00.000Z', '2024-07-03T04:01:00.000Z', '2024-11-03T04:01:00.000Z',
    '2024-11-03T05:30:00.125Z', '2024-11-03T06:30:00.125Z',
  ]);
  assert.equal(report.totals.skipped.ambiguousTime, 5);
  assert.equal(report.totals.skipped.invalidTime, 2);
  assert.throws(() => normalizeExports([json([row], { timezone: 'Fake/Synthetic' })]), /Invalid export timezone/);
});

test('可显式映射不同字段，保留已标记文本的媒体字样', () => {
  const { messages, report } = normalizeExports([
    json([{ author: pair.b, when: day, value: '[图片]', kind: 'text' }], {
      fields: { sender: 'author', timestamp: 'when', text: 'value', type: 'kind' },
      assumeSingleConversation: true,
    }),
    json([{ ...row, type: null, text: '[图片]' }], { assumeText: true }),
    json([{ ...row, type: 'text', text: '\uD800' }]),
  ]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '[图片]');
  assert.equal(messages[0].speakerId, 'b');
  assert.equal(report.totals.skipped.nonText, 1);
  assert.equal(report.totals.skipped.invalidText, 1);
});

test('TXT 仅按选定的格式读取多行，并检出其他发言者和媒体占位', () => {
  const options = {
    ...config, format: 'txt', timezone: 'Asia/Shanghai',
    assumeText: true, assumeSingleConversation: true,
  } as const;
  const { messages, report } = normalizeExports([
    {
      ...options, textLayout: 'time-sender',
      text: '合成说明\r\n'
        + '2024-01-01 08:00:00 测试甲\r\n一行\r\n\r\n第二行\r\n\r\n'
        + '2024-01-01 08:00:00 测试乙\r\n[图片]\r\n'
        + '2024-01-01 08:00:01 第三人\r\n范围外\r\n',
    },
    { ...options, textLayout: 'sender-time', text: '测试乙 2024-01-01 08:00:00\n格式二' },
    {
      ...options, source: 'soul', textLayout: 'bracketed-time',
      text: '[2024-01-01 08:00:00+0800] 测试乙：格式三\n继续',
    },
  ]);
  assert.deepEqual(messages.map(message => message.text), ['一行\n\n第二行', '格式二', '格式三\n继续']);
  assert.equal(report.totals.skipped.otherParticipant, 1);
  assert.equal(report.totals.skipped.nonText, 1);
  assert.equal(report.totals.skipped.malformed, 1);
  assert.throws(() => normalizeExports([{
    ...options, textLayout: 'time-sender', text: '测试乙 2024-01-01 08:00:00\n格式不符',
  }]), /Invalid txt transcript/);
  assert.throws(() => normalizeExports([{
    ...options, textLayout: 'bracketed-time', assumeSingleConversation: false, text: '',
  }]), /Invalid export mapping/);
});

test('TXT 遇到无法解析的疑似新发言头时拒绝整份文件', () => {
  const examples = [
    ['time-sender', '2024-01-01 08:00:00 测试甲', '2024-01-01 8:05:00 第三人'],
    ['sender-time', '测试甲 2024-01-01 08:00:00', '第三人 2024-01-01 8:05:00'],
    ['bracketed-time', '[2024-01-01 08:00:00] 测试甲：', '[2024-01-01 8:05:00] 第三人：'],
    ['time-sender', '2024-01-01 08:00:00 测试甲', '  2024年1月1日 上午8:05 第三人'],
  ] as const;
  for (const [textLayout, goodHeader, badHeader] of examples) {
    assert.throws(() => normalizeExports([{
      ...config, format: 'txt', textLayout, timezone: '+08:00',
      assumeText: true, assumeSingleConversation: true,
      text: [goodHeader, '第一条合成正文', badHeader, '其他人合成正文'].join('\n'),
    }]), /Invalid txt transcript/);
  }
});

test('JSON 键在同一对象内不得重复，JSONL 将重复键单独计入损坏行', () => {
  const good = JSON.stringify({ ...row, notes: [{ detail: '{literal}' }, { detail: '"literal":true' }] });
  const repeated = good.replace('"sender":', String.raw`"\u0073ender":"第三人","sender":`);
  const nested = good.replace('{"detail":"{literal}"}', '{"detail":"first","detail":"second"}');
  assert.throws(() => normalizeExports([json(null, { text: `[${repeated}]` })]), /Invalid json transcript/);
  assert.throws(() => normalizeExports([json(null, { text: `[${nested}]` })]), /Invalid json transcript/);
  const { report } = normalizeExports([{ ...config, format: 'jsonl', text: [good, repeated, nested].join('\n') }]);
  assert.equal(report.totals.accepted, 1);
  assert.equal(report.totals.skipped.malformed, 2);
});

test('损坏的 CSV、JSON 不泄露原文；CSV 列数不符按行计数', () => {
  assert.throws(() => normalizeExports([json(null, { text: '{"synthetic-private-value":' })]),
    error => error instanceof Error && error.message === 'Invalid json transcript.');
  const csv = {
    ...config, format: 'csv',
    text: 'sender,conversationId,timestamp,type,text\n测试甲,synthetic-conversation,1700000000,text,"synthetic-private-value',
  } as const;
  assert.throws(() => normalizeExports([csv]), error => error instanceof Error && error.message === 'Invalid csv transcript.');
  const { report } = normalizeExports([{ ...csv, text: csv.text.replace(',"synthetic-private-value', '') }]);
  assert.equal(report.totals.skipped.malformed, 1);
});

test('预览命令只输出计数，损坏行与文件级失败可由退出码区分', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nf-import-preview-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'manifest.json');
  const file = join(dir, 'wechat.json');
  await writeFile(manifest, JSON.stringify({ exports: [{ ...config, file: 'wechat.json', format: 'json' }] }));
  await writeFile(file, JSON.stringify([row, { ...row, sender: '范围外合成账号' }]));
  const run = async () => {
    const output: string[] = [];
    const errors: string[] = [];
    const status = await runPreview(['--manifest', manifest], value => output.push(value), value => errors.push(value));
    return { status, stdout: output.join('\n'), stderr: errors.join('\n') };
  };
  const partial = await run();
  assert.equal(partial.status, 1);
  assert.equal(partial.stderr, '');
  assert.doesNotMatch(partial.stdout, /测试甲|合成正文|范围外合成账号|synthetic-conversation/);
  assert.deepEqual(JSON.parse(partial.stdout), await previewExports(manifest));
  assert.equal(JSON.parse(partial.stdout).totals.accepted, 1);

  await writeFile(file, JSON.stringify([row]));
  assert.equal((await run()).status, 0);
  await writeFile(file, '{"private-token-in-malformed-file":');
  const failure = await run();
  assert.equal(failure.status, 2);
  assert.equal(failure.stdout, '');
  assert.doesNotMatch(failure.stderr, /private-token|manifest\.json|synthetic-conversation/);
});

test('私有加载先检查所有配置，只读取清单同目录的常规文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nf-import-loading-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'manifest.json');
  const exportPath = join(dir, 'sample.json');
  const entry = { ...config, file: 'sample.json', format: 'json' };
  const saveManifest = (entries: unknown[]) => writeFile(manifest, JSON.stringify({ exports: entries }));
  await writeFile(exportPath, JSON.stringify([row]));
  await saveManifest([entry]);
  assert.equal((await loadExports(manifest)).messages[0].text, row.text);
  for (const file of [exportPath, '../sample.json', 'subdir/sample.json', 'subdir\\sample.json', 'C:sample.json']) {
    await saveManifest([{ ...entry, file }]);
    await assert.rejects(loadExports(manifest), /Invalid exports manifest/);
  }
  await symlink(exportPath, join(dir, 'link.json'));
  await saveManifest([{ ...entry, file: 'link.json' }]);
  await assert.rejects(loadExports(manifest), /Could not read a listed UTF-8 export/);
  await saveManifest([{ ...entry, file: 'missing.json' }, { ...entry, timezone: 'Fake/Synthetic' }]);
  await assert.rejects(loadExports(manifest), /Invalid export timezone/);
  await writeFile(manifest, `{"exports":[],"exports":[${JSON.stringify(entry)}]}`);
  await assert.rejects(loadExports(manifest), /Could not read the UTF-8 exports manifest/);
});
