import { basename, extname } from 'node:path';
import mammoth from 'mammoth';
import { type DocumentSection, extractMarkdownSections } from './document-reader.ts';
import { extractPdfMarkdownFromBytes, ScannedPdfError } from './pdf-importer.ts';
import { SEARCH_BUDGET } from './search-budget.ts';

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.log']);
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_RICH_BYTES = 16 * 1024 * 1024;
const MAX_DOCX_ENTRIES = 500;
const MAX_DOCX_UNCOMPRESSED_BYTES = 40 * 1024 * 1024;
const MAX_DOCX_COMPRESSION_RATIO = 40;

export const SUPPORTED_GROUP_FILE_EXTENSIONS = ['.txt', '.md', '.markdown', '.json', '.csv', '.log', '.pdf', '.docx'] as const;

export type ParsedGroupDocument = Readonly<{
  title: string;
  format: 'text' | 'pdf' | 'docx';
  text: string;
  truncated: boolean;
  totalExtractedChars: number;
  sections: readonly DocumentSection[];
}>;

export type GroupFileParseResult =
  | { readonly ok: true; readonly document: ParsedGroupDocument }
  | {
      readonly ok: false;
      readonly code: 'unsupported-format' | 'too-large' | 'invalid-file' | 'scanned-pdf' | 'empty';
      readonly message: string;
    };

export function maxBytesForExtension(ext: string): number | undefined {
  const lower = ext.toLowerCase();
  if (TEXT_EXTENSIONS.has(lower)) return MAX_TEXT_BYTES;
  if (lower === '.pdf' || lower === '.docx') return MAX_RICH_BYTES;
  return undefined;
}

function assertSafeDocxZip(bytes: Uint8Array): void {
  if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error('Invalid DOCX ZIP header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid DOCX ZIP directory');
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries === 0 || totalEntries > MAX_DOCX_ENTRIES || cdOffset + cdSize > eocdOffset) {
    throw new Error('DOCX archive exceeds safety limits');
  }

  let pos = cdOffset;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > eocdOffset || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('Corrupt DOCX central directory');
    }
    const compressed = view.getUint32(pos + 20, true);
    const uncompressed = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) {
      throw new Error('DOCX archive exceeds 32-bit ZIP safety limits');
    }
    totalCompressed += compressed;
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new Error('DOCX uncompressed content exceeds safety limit');
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (
    (totalCompressed > 64 * 1024 && totalUncompressed > totalCompressed * MAX_DOCX_COMPRESSION_RATIO)
    || (totalCompressed === 0 && totalUncompressed > 1024 * 1024)
  ) {
    throw new Error('DOCX compression ratio exceeds safety limit');
  }
}

function normalizeExtracted(raw: string): string {
  return raw.replace(/\r\n?/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function buildParsedDocument(title: string, format: 'text' | 'pdf' | 'docx', rawText: string): ParsedGroupDocument {
  const normalized = normalizeExtracted(rawText);
  const text = normalized.slice(0, SEARCH_BUDGET.documentMaxChars);
  const sections = extractMarkdownSections(text).filter(section => section.offset < text.length);
  return {
    title: title.slice(0, 160),
    format,
    text,
    truncated: normalized.length > text.length,
    totalExtractedChars: normalized.length,
    sections,
  };
}

export async function parseGroupFileBytes(bytes: Uint8Array, fileName: string): Promise<GroupFileParseResult> {
  const cleanName = basename(fileName).slice(0, 160) || 'group-file';
  const ext = extname(cleanName).toLowerCase();
  const limit = maxBytesForExtension(ext);
  if (limit === undefined) {
    return {
      ok: false,
      code: 'unsupported-format',
      message: `暂不支持该文件格式（仅支持 ${SUPPORTED_GROUP_FILE_EXTENSIONS.join(' / ')}）。`,
    };
  }
  if (bytes.byteLength <= 0) {
    return { ok: false, code: 'empty', message: '文件内容为空，无法读取。' };
  }
  if (bytes.byteLength > limit) {
    return { ok: false, code: 'too-large', message: `文件体积超过限制（该格式上限 ${Math.round(limit / (1024 * 1024))} MiB）。` };
  }

  if (TEXT_EXTENSIONS.has(ext)) {
    if (bytes.includes(0)) {
      return { ok: false, code: 'invalid-file', message: '文件包含二进制空字节，无法按文本解析。' };
    }
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const doc = buildParsedDocument(cleanName, 'text', decoded);
    if (!doc.text) return { ok: false, code: 'empty', message: '文件没有可读文本内容。' };
    return { ok: true, document: doc };
  }

  if (ext === '.pdf') {
    try {
      const { title, markdown } = await extractPdfMarkdownFromBytes(bytes, cleanName);
      const doc = buildParsedDocument(title || cleanName, 'pdf', markdown);
      if (!doc.text) return { ok: false, code: 'empty', message: 'PDF 没有可提取的文字内容。' };
      return { ok: true, document: doc };
    } catch (error) {
      if (error instanceof ScannedPdfError) {
        return { ok: false, code: 'scanned-pdf', message: '该 PDF 疑似扫描件或缺少可提取文字，无法直接读取。' };
      }
      return { ok: false, code: 'invalid-file', message: 'PDF 文件无效或页数超出限制，无法解析。' };
    }
  }

  try {
    assertSafeDocxZip(bytes);
    const extracted = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    const doc = buildParsedDocument(cleanName, 'docx', extracted.value);
    if (!doc.text) return { ok: false, code: 'empty', message: 'DOCX 文档没有可读文本内容。' };
    return { ok: true, document: doc };
  } catch {
    return { ok: false, code: 'invalid-file', message: 'DOCX 文件无效或超出解压安全限制，无法解析。' };
  }
}
