import { basename, extname } from 'node:path';
import { createInflateRaw } from 'node:zlib';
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
const DOCX_RATIO_FLOOR_BYTES = 1024 * 1024;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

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

type DocxZipEntry = Readonly<{
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataStart: number;
  dataEnd: number;
}>;

function parseDocxZipEntries(bytes: Uint8Array): { entries: DocxZipEntry[]; totalCompressed: number } {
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

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (
    diskNumber !== 0
    || cdDisk !== 0
    || diskEntries !== totalEntries
    || totalEntries === 0
    || totalEntries === 0xffff
    || totalEntries > MAX_DOCX_ENTRIES
    || cdSize === 0xffffffff
    || cdOffset === 0xffffffff
    || cdOffset + cdSize > eocdOffset
  ) {
    throw new Error('DOCX archive exceeds safety limits');
  }

  const cdEnd = cdOffset + cdSize;
  const entries: DocxZipEntry[] = [];
  let pos = cdOffset;
  let totalCompressed = 0;
  let totalDeclaredUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('Corrupt DOCX central directory');
    }
    const cdFlags = view.getUint16(pos + 8, true);
    const cdMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) throw new Error('Corrupt DOCX central directory');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error('DOCX archive exceeds 32-bit ZIP safety limits');
    }
    if (cdMethod !== ZIP_METHOD_STORED && cdMethod !== ZIP_METHOD_DEFLATE) {
      throw new Error('Unsupported DOCX compression method');
    }
    if (localHeaderOffset + 30 > cdOffset || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error('Corrupt DOCX local file header');
    }

    const lfhFlags = view.getUint16(localHeaderOffset + 6, true);
    const lfhMethod = view.getUint16(localHeaderOffset + 8, true);
    const lfhCompressed = view.getUint32(localHeaderOffset + 18, true);
    const lfhUncompressed = view.getUint32(localHeaderOffset + 22, true);
    const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    if (((cdFlags | lfhFlags) & 0x0001) !== 0 || lfhMethod !== cdMethod) {
      throw new Error('Unsupported or inconsistent DOCX entry header');
    }
    if (lfhCompressed === 0xffffffff || lfhUncompressed === 0xffffffff) {
      throw new Error('DOCX archive exceeds 32-bit ZIP safety limits');
    }
    const hasDataDescriptor = ((cdFlags | lfhFlags) & 0x0008) !== 0;
    if (!hasDataDescriptor && (lfhCompressed !== compressedSize || lfhUncompressed !== uncompressedSize)) {
      throw new Error('Mismatched DOCX local and central directory sizes');
    }

    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new Error('DOCX entry exceeds archive bounds');

    totalCompressed += compressedSize;
    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new Error('DOCX uncompressed content exceeds safety limit');
    }

    entries.push({ method: cdMethod, compressedSize, uncompressedSize, localHeaderOffset, dataStart, dataEnd });
    pos = nextPos;
  }

  entries.sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  for (let i = 1; i < entries.length; i++) {
    if (entries[i - 1]!.dataEnd > entries[i]!.localHeaderOffset) {
      throw new Error('Overlapping DOCX ZIP entries are not allowed');
    }
  }

  const maxAllowedUncompressed = Math.min(
    MAX_DOCX_UNCOMPRESSED_BYTES,
    Math.max(DOCX_RATIO_FLOOR_BYTES, totalCompressed * MAX_DOCX_COMPRESSION_RATIO),
  );
  if (totalDeclaredUncompressed > maxAllowedUncompressed) {
    throw new Error('DOCX compression ratio exceeds safety limit');
  }

  return { entries, totalCompressed };
}

function measureInflatedBytes(compressed: Uint8Array, maxBytes: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const inflater = createInflateRaw({ chunkSize: 16 * 1024 });
    let total = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(error);
    };
    inflater.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new Error('DOCX uncompressed content exceeds safety limit'));
      }
    });
    inflater.on('error', fail);
    inflater.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(total);
      }
    });
    inflater.end(compressed);
  });
}

async function assertSafeDocxZip(bytes: Uint8Array): Promise<void> {
  const { entries, totalCompressed } = parseDocxZipEntries(bytes);
  const maxAllowedUncompressed = Math.min(
    MAX_DOCX_UNCOMPRESSED_BYTES,
    Math.max(DOCX_RATIO_FLOOR_BYTES, totalCompressed * MAX_DOCX_COMPRESSION_RATIO),
  );

  let totalActualUncompressed = 0;
  for (const entry of entries) {
    const remainingBudget = maxAllowedUncompressed - totalActualUncompressed;
    if (remainingBudget < 0) {
      throw new Error('DOCX uncompressed content exceeds safety limit');
    }
    const payload = bytes.subarray(entry.dataStart, entry.dataEnd);
    let actualUncompressed: number;
    if (entry.method === ZIP_METHOD_STORED) {
      actualUncompressed = payload.byteLength;
      if (actualUncompressed > remainingBudget) {
        throw new Error('DOCX uncompressed content exceeds safety limit');
      }
    } else {
      const entryLimit = Math.min(remainingBudget, entry.uncompressedSize);
      actualUncompressed = await measureInflatedBytes(payload, entryLimit);
    }
    if (actualUncompressed !== entry.uncompressedSize) {
      throw new Error('DOCX entry inflated size does not match header');
    }
    totalActualUncompressed += actualUncompressed;
    if (totalActualUncompressed > maxAllowedUncompressed) {
      throw new Error('DOCX compression ratio exceeds safety limit');
    }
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
    await assertSafeDocxZip(bytes);
    const extracted = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    const doc = buildParsedDocument(cleanName, 'docx', extracted.value);
    if (!doc.text) return { ok: false, code: 'empty', message: 'DOCX 文档没有可读文本内容。' };
    return { ok: true, document: doc };
  } catch {
    return { ok: false, code: 'invalid-file', message: 'DOCX 文件无效或超出解压安全限制，无法解析。' };
  }
}
