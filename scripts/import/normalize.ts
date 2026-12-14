const sourceNames = ['wechat', 'soul'] as const;
export type Source = typeof sourceNames[number];
type Speaker = 'a' | 'b';
type TextLayout = 'time-sender' | 'sender-time' | 'bracketed-time';
const columnNames = {
  sender: ['sender', 'senderId', 'from', 'fromUser', '发言人', '发送人', '发送者', '发送方'],
  recipient: ['recipient', 'recipientId', 'receiver', 'to', '接收人', '接收方'],
  conversation: ['conversationId', 'chatId', 'talker', '会话ID', '会话编号', '聊天对象'],
  group: ['isGroup', '群聊标记', '是否群聊'],
  conversationType: ['conversationType', 'chatType', '会话类型'],
  members: ['participants', 'members', '会话成员'],
  id: ['messageId', 'msgId', 'id', '消息ID', '消息编号'],
  timestamp: ['timestamp', 'sentAt', 'createdAt', 'time', 'createTime', '时间戳', '发送时间', '时间', '日期时间'],
  text: ['text', 'body', 'content', '内容', '消息内容', '正文'],
  type: ['type', 'messageType', 'msgType', '消息类型', '类型'],
} as const;
type FieldName = keyof typeof columnNames;
const fieldNames = Object.keys(columnNames) as FieldName[];
const sensitiveFields = new Set<FieldName>(['sender', 'recipient', 'conversation', 'group', 'conversationType', 'members', 'type']);

export type ExportConfig = {
  source: Source;
  format: 'csv' | 'json' | 'jsonl' | 'txt';
  conversationId: string;
  participants: Record<Speaker, string>;
  timezone?: string;
  fields?: Partial<Record<FieldName, string>>;
  assumeSingleConversation?: boolean;
  assumeText?: boolean;
  textLayout?: TextLayout;
};
export type ExportInput = ExportConfig & { text: string };

export type NormalizedMessage = {
  speakerId: Speaker;
  sentAt: number;
  text: string;
  source: Source;
  sourceConversationId: string;
  sourceMessageId: string | null;
};

const skippedReasons = [
  'malformed', 'group', 'otherConversation', 'otherParticipant', 'ambiguousFields',
  'nonText', 'missingType', 'invalidText', 'oversizeText', 'invalidTime', 'ambiguousTime', 'idConflict',
] as const;
type Skip = typeof skippedReasons[number];

type Counts = {
  rows: number;
  accepted: number;
  duplicates: number;
  withoutSourceId: number;
  skipped: Record<Skip, number>;
};

export type ImportReport = {
  bySource: Record<Source, Counts>;
  totals: Counts;
};

export type NormalizedImport = {
  messages: NormalizedMessage[];
  report: ImportReport;
};

type Row = Record<string, unknown>;
type Candidate = { message: NormalizedMessage; order: number };
const malformed = Symbol('malformed');
const conflicting = Symbol('conflicting');
const fieldSet = new Set<string>(fieldNames);
const formats = new Set(['csv', 'json', 'jsonl', 'txt']);
const layouts = new Set(['time-sender', 'sender-time', 'bracketed-time']);
const empty = (value: unknown) => value === undefined || value === null || value === '';
const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown) => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && value.length && value.trim() === value ? value : null;
};

function newCounts(): Counts {
  return {
    rows: 0, accepted: 0, duplicates: 0, withoutSourceId: 0,
    skipped: Object.fromEntries(skippedReasons.map(reason => [reason, 0])) as Counts['skipped'],
  };
}

function validConfig(input: ExportConfig): boolean {
  if (!isRow(input) || !sourceNames.includes(input.source) || !formats.has(input.format)
      || typeof input.conversationId !== 'string' || !identifier(input.conversationId)
      || !isRow(input.participants) || typeof input.participants.a !== 'string' || typeof input.participants.b !== 'string'
      || !identifier(input.participants.a) || !identifier(input.participants.b)
      || input.participants.a === input.participants.b) return false;
  if (input.assumeText !== undefined && typeof input.assumeText !== 'boolean') return false;
  if (input.assumeSingleConversation !== undefined && typeof input.assumeSingleConversation !== 'boolean') return false;
  if (input.timezone !== undefined && typeof input.timezone !== 'string') return false;
  if (input.format === 'txt' && (!input.textLayout || !layouts.has(input.textLayout)
      || input.assumeSingleConversation !== true || input.assumeText !== true || input.fields !== undefined)) return false;
  if (input.format !== 'txt' && input.textLayout !== undefined) return false;
  if (input.fields === undefined) return true;
  if (!isRow(input.fields)) return false;
  const entries = Object.entries(input.fields);
  return entries.every(([key, name]) => fieldSet.has(key) && typeof name === 'string' && Boolean(identifier(name)))
    && new Set(entries.map(([, name]) => name)).size === entries.length;
}

export function validateExportMappings(inputs: readonly ExportConfig[]): void {
  if (!inputs.length) throw new Error('At least one export is required.');
  const configuredPairs = new Map<string, ExportConfig['participants']>();
  for (const input of inputs) {
    if (!validConfig(input)) throw new Error('Invalid export mapping.');
    try { zoneParser(input.timezone); }
    catch { throw new Error('Invalid export timezone.'); }
    const key = JSON.stringify([input.source, input.conversationId]);
    const existing = configuredPairs.get(key);
    if (existing && (existing.a !== input.participants.a || existing.b !== input.participants.b)) {
      throw new Error('Conflicting participant mappings for one source conversation.');
    }
    configuredPairs.set(key, input.participants);
  }
}

function parseCsv(text: string): unknown[] {
  const rows: string[][] = [];
  let columns: string[] = [];
  let field = '';
  let state: 'initial' | 'unquoted' | 'quoted' | 'closed' = 'initial';
  function pushField() {
    columns.push(field);
    field = '';
    state = 'initial';
  }
  function pushRow() {
    pushField();
    if (columns.length !== 1 || columns[0] !== '') rows.push(columns);
    columns = [];
  }
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (state === 'quoted') {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') state = 'closed';
      else field += char;
    } else if (char === ',') pushField();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      pushRow();
    } else if (state === 'initial' && char === '"') state = 'quoted';
    else {
      if (char === '"' || state === 'closed') throw new Error('Invalid CSV quoting.');
      field += char;
      state = 'unquoted';
    }
  }
  if (state === 'quoted') throw new Error('Invalid CSV quoting.');
  pushRow();
  const headers = rows.shift()?.map(header => header.trim());
  if (!headers?.every(Boolean) || new Set(headers).size !== headers.length) throw new Error('Invalid CSV headers.');
  return rows.map(row => row.length === headers.length
    ? Object.fromEntries(headers.map((header, i) => [header, row[i]])) : malformed);
}

// Calendar parsing is deliberately restricted to year-first dates, exact offsets and unambiguous epoch units.
const calendarTime = '(\\d{4})([-/])(\\d{2})\\2(\\d{2})[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,3}))?)?(?: ?(Z|[+-]\\d{2}:?\\d{2}))?';
const calendarPattern = new RegExp(`^${calendarTime}$`);
const headerTime = '\\d{4}[-/]\\d{2}[-/]\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?: ?(?:Z|[+-]\\d{2}:?\\d{2}))?';
const textHeaders = {
  'time-sender': new RegExp(`^(${headerTime})[ \\t]+(.+)$`),
  'sender-time': new RegExp(`^(.+?)[ \\t]+(${headerTime})$`),
  'bracketed-time': new RegExp(`^\\[(${headerTime})\\][ \\t]+(.+?)[：:](?:[ \\t]?(.*))?$`),
};
const suspectedDate = '\\d{2,4}[-/.年]\\d{1,2}[-/.月]\\d{1,4}日?';
const suspectedTime = '(?:[T \\t]+(?:上午|下午)?[ \\t]*\\d{1,2}[:：]\\d{1,2})';
const suspectedTextHeader = new RegExp(`(?:^[ \\t]*[\\[［]?${suspectedDate}(?:${suspectedTime}|[ \\t]*[\\]］])|[ \\t]${suspectedDate}${suspectedTime}\\S*[ \\t]*$)`);

function parseText(text: string, layout: TextLayout): unknown[] {
  const rows: unknown[] = [];
  let record: { sender: string; timestamp: string; lines: string[] } | undefined;
  let stray = false;
  function flush() {
    if (record) {
      // An empty line immediately before the next header separates records.
      if (record.lines.at(-1) === '') record.lines.pop();
      rows.push({ sender: record.sender, timestamp: record.timestamp, text: record.lines.join('\n') });
    } else if (stray) rows.push(malformed);
    record = undefined;
    stray = false;
  }
  for (const line of text.split(/\r\n|\n|\r/)) {
    const match = textHeaders[layout].exec(line);
    if (match) {
      flush();
      const [first, second] = [match[1], match[2]];
      record = {
        sender: (layout === 'sender-time' ? first : second).trim(),
        timestamp: layout === 'sender-time' ? second : first,
        lines: layout === 'bracketed-time' && match[3] ? [match[3]] : [],
      };
    } else if (suspectedTextHeader.test(line) || Object.values(textHeaders).some(pattern => pattern.test(line))) {
      // A partial header or a second layout is ambiguous with multiline text.
      throw new Error('Ambiguous text transcript header.');
    } else if (record) record.lines.push(line);
    else if (line.trim()) stray = true;
  }
  flush();
  return rows;
}

function own(row: Row, name: string): unknown {
  return Object.hasOwn(row, name) ? row[name] : undefined;
}

/** Rejects duplicate keys after decoding escapes, within each JSON object. */
export function parseJson(text: string): unknown {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error('Invalid JSON syntax.'); }
  const objects: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}]/g)) {
    const token = match[0];
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else {
      let next = match.index + token.length;
      while (/^[ \t\r\n]$/.test(text[next] ?? '')) next++;
      if (text[next] !== ':') continue;
      const key = JSON.parse(token) as string;
      const keys = objects.at(-1)!;
      if (keys.has(key)) throw new Error('Duplicate JSON key.');
      keys.add(key);
    }
  }
  return value;
}

function parse(input: ExportInput): { rows: unknown[]; metadata?: Row } {
  const text = input.text.replace(/^\uFEFF/, '');
  if (input.format === 'csv') return { rows: parseCsv(text) };
  if (input.format === 'txt') return { rows: parseText(text, input.textLayout!) };
  if (input.format === 'jsonl') {
    return { rows: text.split(/\r\n|\n|\r/).filter(line => line.trim()).map(line => {
      try { return parseJson(line); }
      catch { return malformed; }
    }) };
  }
  const data = parseJson(text);
  if (Array.isArray(data)) return { rows: data };
  if (isRow(data)) {
    const rows = ['messages', 'records', '消息', '聊天记录'].filter(name => Object.hasOwn(data, name));
    if (rows.length === 1 && Array.isArray(own(data, rows[0]))) {
      return { rows: own(data, rows[0]) as unknown[], metadata: data };
    }
  }
  throw new Error('Invalid JSON transcript shape.');
}

function field(row: Row, name: FieldName, mapping: ExportInput['fields']): unknown {
  const configured = mapping && Object.hasOwn(mapping, name) ? mapping[name] : undefined;
  const aliases = columnNames[name];
  const keys = configured === undefined ? aliases : sensitiveFields.has(name)
    ? new Set<string>([configured, ...aliases]) : [configured];
  const values = [...keys].filter(key => Object.hasOwn(row, key)).map(key => row[key]);
  const populated = values.filter(value => !empty(value));
  if (populated.some(value => value !== populated[0])) return conflicting;
  if (values.length) return populated.length ? populated[0] : values[0];
  return undefined;
}

function offsetMinutes(value: string): number | undefined {
  if (value === 'Z') return 0;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || /^-00:?00$/.test(value)) return undefined;
  return (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1);
}

function utc(parts: number[]): number {
  const [year, month, day, hour, minute, second, millis = 0] = parts;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
    || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return NaN;
  return date.getTime();
}

function zoneParser(timezone: string | undefined) {
  if (timezone === undefined) return () => 'ambiguousTime' as const;
  const fixed = offsetMinutes(timezone);
  if (fixed !== undefined) return (localTime: number) => localTime - fixed * 60_000;
  if (!timezone || /^[+-]/.test(timezone)) throw new Error('Invalid export timezone.');
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  function localStamp(at: number): number {
    const values = new Map(formatter.formatToParts(at).map(part => [part.type, Number(part.value)]));
    return utc(['year', 'month', 'day', 'hour', 'minute', 'second'].map(key => values.get(key as Intl.DateTimeFormatPartTypes)!));
  }
  const offsetsByDay = new Map<number, Set<number>>();
  return (localTime: number): number | 'ambiguousTime' => {
    const date = Math.floor(localTime / 86_400_000) * 86_400_000;
    let offsets = offsetsByDay.get(date);
    if (!offsets) {
      offsets = new Set();
      for (let hours = -24; hours <= 48; hours += 6) {
        const sample = date + hours * 3_600_000;
        offsets.add(localStamp(sample) - sample);
      }
      offsetsByDay.set(date, offsets);
    }
    const second = Math.floor(localTime / 1000) * 1000;
    const candidates = [...offsets].map(offset => localTime - offset)
      .filter(at => localStamp(at) === second);
    return candidates.length === 1 ? candidates[0] : 'ambiguousTime';
  };
}

function timestamp(value: unknown, localZone: ReturnType<typeof zoneParser>): number | 'invalidTime' | 'ambiguousTime' {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string') return 'invalidTime';
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  if (/^\d{13}$/.test(value)) return Number(value);
  const match = calendarPattern.exec(value);
  if (!match) return /^\d{1,2}[-/]\d{1,2}[-/]\d{4}\b/.test(value) ? 'ambiguousTime' : 'invalidTime';
  const [, year, , month, day, hour, minute, second = '0', millis = '', explicitZone] = match;
  if (Number(year) < 1) return 'invalidTime';
  const localTime = utc([year, month, day, hour, minute, second, millis.padEnd(3, '0')].map(Number));
  if (!Number.isFinite(localTime)) return 'invalidTime';
  if (!explicitZone) return localZone(localTime);
  const offset = offsetMinutes(explicitZone);
  if (offset === undefined) return /^-00:?00$/.test(explicitZone) ? 'ambiguousTime' : 'invalidTime';
  return localTime - offset * 60_000;
}

const groupKinds = new Set(['group', 'groupchat', 'group_chat', '群聊', '群']);
const directKinds = new Set(['direct', 'private', 'single', 'dm', 'p2p', 'one-to-one', '私聊', '单聊', '一对一']);
const groupFlags = new Set(['true', '1', 'yes', '是']);
const nonGroupFlags = new Set(['false', '0', 'no', '否']);
const textKinds = new Set(['text', 'plain', 'plaintext', 'text/plain', '文本', '文字', '纯文本']);
const mediaPlaceholder = /^(?:\[(?:图片|照片|语音|音频|视频|文件|动画表情|表情包|位置|链接|转账|红包|通话|撤回|系统消息|image|audio|video|file)\]|\[(?:系统|system)[:：].*\])$/i;

const token = (value: unknown) => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return String(value).trim().toLowerCase();
  }
  return '?';
};

const scopeFields = ['conversation', 'conversationType', 'group', 'members'] as const;
type ScopeValues = Record<typeof scopeFields[number], unknown>;

function scopeIssue(scope: ScopeValues, input: ExportInput): Skip | undefined {
  if (Object.values(scope).includes(conflicting)) return 'ambiguousFields';
  const kind = token(scope.conversationType);
  const group = token(scope.group);
  const conversation = identifier(scope.conversation);
  if (groupKinds.has(kind) || groupFlags.has(group) || conversation?.endsWith('@chatroom')
      || input.conversationId.endsWith('@chatroom') || (Array.isArray(scope.members) && scope.members.length > 2)) return 'group';
  if ((kind && !directKinds.has(kind)) || (group && !nonGroupFlags.has(group))
      || (scope.conversation !== undefined && conversation !== input.conversationId)) return 'otherConversation';
  const { a, b } = input.participants;
  if (!empty(scope.members) && (!Array.isArray(scope.members) || scope.members.length !== 2
      || !scope.members.some(member => identifier(member) === a) || !scope.members.some(member => identifier(member) === b))) {
    return 'otherParticipant';
  }
}

function validateRow(row: unknown, metadata: Row | undefined, input: ExportInput,
                     localZone: ReturnType<typeof zoneParser>): NormalizedMessage | Skip {
  if (!isRow(row)) return 'malformed';
  const values = Object.fromEntries(fieldNames.map(name => [name, field(row, name, input.fields)])) as Record<FieldName, unknown>;
  if (Object.values(values).includes(conflicting)) return 'ambiguousFields';
  const rowIssue = scopeIssue(values, input);
  if (rowIssue) return rowIssue;
  const container = metadata
    ? Object.fromEntries(scopeFields.map(name => [name, field(metadata, name, input.fields)])) as ScopeValues
    : undefined;
  const containerIssue = container && scopeIssue(container, input);
  if (containerIssue) return containerIssue;
  if (values.conversation === undefined && container?.conversation === undefined && !input.assumeSingleConversation) {
    return 'otherConversation';
  }
  const sender = identifier(values.sender);
  const { a, b } = input.participants;
  const speakerId = sender === a ? 'a' : sender === b ? 'b' : null;
  if (!speakerId || (!empty(values.recipient) && identifier(values.recipient) !== (speakerId === 'a' ? b : a))) {
    return 'otherParticipant';
  }
  const type = token(values.type);
  if (!type && !input.assumeText) return 'missingType';
  if (type && !textKinds.has(type) && !(type === '1' && input.source === 'wechat')) return 'nonText';
  const text = values.text;
  if (typeof text !== 'string' || !text.trim() || text.includes('\u0000') || !text.isWellFormed()) return 'invalidText';
  if (!type && mediaPlaceholder.test(text.trim())) return 'nonText';
  if ([...text].length > 2000) return 'oversizeText';
  const sentAt = timestamp(values.timestamp, localZone);
  if (typeof sentAt !== 'number') return sentAt;
  const sourceMessageId = empty(values.id) ? null : identifier(values.id);
  if (!sourceMessageId && !empty(values.id)) return 'malformed';
  return { speakerId, sentAt, text, source: input.source, sourceConversationId: input.conversationId, sourceMessageId };
}

export function normalizeExports(inputs: readonly ExportInput[]): NormalizedImport {
  validateExportMappings(inputs);
  const bySource = { wechat: newCounts(), soul: newCounts() };
  const withId = new Map<string, Candidate[]>();
  const accepted: Candidate[] = [];
  let order = 0;
  for (const input of inputs) {
    if (typeof input.text !== 'string') throw new Error('Invalid export text.');
    const localZone = zoneParser(input.timezone);
    let parsed: ReturnType<typeof parse>;
    try { parsed = parse(input); }
    catch { throw new Error(`Invalid ${input.format} transcript.`); }

    const counts = bySource[input.source];
    for (const row of parsed.rows) {
      counts.rows++;
      const message = validateRow(row, parsed.metadata, input, localZone);
      if (typeof message === 'string') {
        counts.skipped[message]++;
        continue;
      }
      const candidate = { message, order: order++ };
      if (message.sourceMessageId === null) {
        counts.withoutSourceId++;
        accepted.push(candidate);
        continue;
      }
      const key = JSON.stringify([message.source, message.sourceConversationId, message.sourceMessageId]);
      const existing = withId.get(key);
      if (existing) existing.push(candidate);
      else withId.set(key, [candidate]);
    }
  }
  for (const entries of withId.values()) {
    const first = entries[0];
    const { source, speakerId, sentAt, text } = first.message;
    const counts = bySource[source];
    if (entries.some(({ message }) => message.speakerId !== speakerId || message.sentAt !== sentAt || message.text !== text)) {
      counts.skipped.idConflict += entries.length;
    } else {
      counts.duplicates += entries.length - 1;
      accepted.push(first);
    }
  }
  accepted.sort((left, right) => left.message.sentAt - right.message.sentAt || left.order - right.order);
  const messages = accepted.map(({ message }) => {
    bySource[message.source].accepted++;
    return message;
  });
  const totals = newCounts();
  for (const counts of Object.values(bySource)) {
    totals.rows += counts.rows;
    totals.accepted += counts.accepted;
    totals.duplicates += counts.duplicates;
    totals.withoutSourceId += counts.withoutSourceId;
    for (const reason of skippedReasons) totals.skipped[reason] += counts.skipped[reason];
  }
  return { messages, report: { bySource, totals } };
}
