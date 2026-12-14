import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import {
  normalizeExports, parseJson, validateExportMappings,
  type ExportConfig, type ExportInput, type ImportReport, type NormalizedImport,
} from './normalize.ts';

type ManifestEntry = ExportConfig & { file: string };

async function readUtf8(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Expected a regular file.');
    return new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
  } finally {
    await file.close();
  }
}

function isEntry(value: unknown): value is ManifestEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const { file, format } = entry;
  return typeof file === 'string' && !/[/\\:\u0000]/.test(file)
    && ['csv', 'json', 'jsonl', 'txt'].some(value => format === value && extname(file).toLowerCase() === `.${value}`)
    && !Object.hasOwn(entry, 'text');
}

/** Loads validated messages privately from the manifest and its listed sibling files. */
export async function loadExports(manifestPath: string): Promise<NormalizedImport> {
  let manifest: unknown;
  try { manifest = parseJson(await readUtf8(manifestPath)); }
  catch { throw new Error('Could not read the UTF-8 exports manifest.'); }
  if (!manifest || typeof manifest !== 'object' || !Object.hasOwn(manifest, 'exports')) {
    throw new Error('Expected an exports manifest.');
  }
  const entries = (manifest as { exports: unknown }).exports;
  if (!Array.isArray(entries) || !entries.length || !entries.every(isEntry)) throw new Error('Invalid exports manifest.');
  validateExportMappings(entries);
  const paths = entries.map(({ file }) => resolve(dirname(manifestPath), file));
  if (paths.includes(resolve(manifestPath))) throw new Error('An export cannot be the manifest.');
  const inputs: ExportInput[] = [];
  for (const [index, { file, ...config }] of entries.entries()) {
    try { inputs.push({ ...config, text: await readUtf8(paths[index]) }); }
    catch { throw new Error('Could not read a listed UTF-8 export.'); }
  }
  return normalizeExports(inputs);
}

/** The public-facing preview returns counts only. */
export async function previewExports(manifestPath: string): Promise<ImportReport> {
  return (await loadExports(manifestPath)).report;
}

const usage = `Usage: node scripts/import/preview.ts --manifest MANIFEST.json

Manifest example for an explicitly selected one-to-one export:
{"exports":[{"file":"example.csv","source":"wechat","format":"csv",
"conversationId":"example-conversation","participants":{"a":"example-a","b":"example-b"},
"timezone":"Asia/Shanghai"}]}

The exports must be local UTF-8 files named in the manifest's own directory.
For different headers, set fields
(supported: sender, recipient, conversation, group, conversationType, members,
id, timestamp, text, type). Only use assumeSingleConversation or assumeText if
you have checked the export's coverage or text-only format, respectively.
For TXT set both flags and choose textLayout: time-sender (time sender),
sender-time (sender time), or bracketed-time ([time] sender: optional text).
Use year-first calendar times, an offset per timestamp, or a manifest timezone.
Exit 1 means some rows were rejected. Exit 2 means the preview could not run.`;

export async function runPreview(args: readonly string[], log = console.log, error = console.error): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    log(usage);
    return 0;
  }
  if (args.length !== 2 || args[0] !== '--manifest' || !args[1]) {
    error('Usage: node scripts/import/preview.ts --manifest MANIFEST.json');
    return 2;
  }
  try {
    const report = await previewExports(args[1]);
    log(JSON.stringify(report));
    return Object.values(report.totals.skipped).some(count => count > 0) ? 1 : 0;
  } catch {
    error('Preview could not complete. Check the export manifest, encoding, timezone and file format.');
    return 2;
  }
}

if (import.meta.main) process.exitCode = await runPreview(process.argv.slice(2));
