import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { extractText, getDocumentProxy, getMeta } from 'unpdf';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import { KnowledgeStore } from './store.ts';

export class ScannedPdfError extends Error {}

const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_PDF_PAGES = 200;
const MIN_TOTAL_CHARS = 20;
const MIN_AVG_PAGE_CHARS = 15;
const MAX_GARBLE_RATIO = 0.1;

function sanitizeTitle(filename: string, metadataTitle?: string): string {
  const raw = metadataTitle?.trim() || basename(filename);
  const cleaned = raw
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s]*/gu, '资料')
    .replace(/[\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .trim();
  return (cleaned || 'PDF 资料').slice(0, 160);
}

function normalizePageText(value: string): string {
  return value
    .replace(/\r\n?/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

export async function extractPdfMarkdownFromBytes(
  bytes: Uint8Array,
  filename: string,
): Promise<{ title: string; markdown: string }> {
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_PDF_BYTES) {
    throw new Error('PDF file is empty or exceeds 16 MiB limit');
  }
  if (bytes.byteLength < 5 || Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') {
    throw new Error('Invalid PDF file header');
  }

  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const { totalPages, text: rawPages } = await extractText(pdf, { mergePages: false });
    if (totalPages < 1 || totalPages > MAX_PDF_PAGES) {
      throw new Error(`PDF page count (${totalPages}) must be between 1 and ${MAX_PDF_PAGES}`);
    }
    let metaTitle: string | undefined;
    try {
      const meta = await getMeta(pdf);
      if (typeof meta.info?.Title === 'string' && meta.info.Title.trim()) {
        metaTitle = meta.info.Title.trim();
      }
    } catch {
      metaTitle = undefined;
    }

    const pages = rawPages.map(normalizePageText);
    let totalNonSpace = 0;
    let sparsePages = 0;
    let garbleCount = 0;
    const sections: string[] = [];

    for (let i = 0; i < pages.length; i++) {
      const pageText = pages[i]!;
      const nonSpace = pageText.replace(/\s+/gu, '');
      totalNonSpace += nonSpace.length;
      if (nonSpace.length < MIN_AVG_PAGE_CHARS) sparsePages++;
      for (const ch of nonSpace) {
        if (ch === '\uFFFD') garbleCount++;
      }
      if (pageText) {
        sections.push(`## 第 ${i + 1} 页\n\n${pageText}`);
      }
    }

    if (
      totalNonSpace < MIN_TOTAL_CHARS
      || (totalNonSpace / totalPages < MIN_AVG_PAGE_CHARS && sparsePages / totalPages > 0.5)
      || garbleCount / totalNonSpace > MAX_GARBLE_RATIO
    ) {
      throw new ScannedPdfError('PDF appears to be scanned or has insufficient extractable text; convert to Markdown with Docling or MinerU before importing');
    }

    const markdown = sections.join('\n\n');
    if (markdown.length > 4 * 1024 * 1024) {
      throw new Error('Extracted PDF text exceeds 4 MiB limit');
    }
    return { title: sanitizeTitle(filename, metaTitle), markdown };
  } finally {
    const cleanup = pdf as unknown as { destroy?: () => Promise<void>; cleanup?: () => Promise<void> };
    if (typeof cleanup.destroy === 'function') await cleanup.destroy();
    else if (typeof cleanup.cleanup === 'function') await cleanup.cleanup();
  }
}

export async function importPdf(
  store: KnowledgeStore,
  group: GroupScope,
  filename: string,
  options?: { visibility?: SourceVisibility },
) {
  if (extname(filename).toLowerCase() !== '.pdf') {
    throw new Error('Unsupported document format. Use a .pdf file');
  }
  const size = statSync(filename).size;
  if (size <= 0 || size > MAX_PDF_BYTES) {
    throw new Error('PDF file is empty or exceeds 16 MiB limit');
  }
  const bytes = new Uint8Array(readFileSync(filename));
  const { title, markdown } = await extractPdfMarkdownFromBytes(bytes, filename);
  return store.importSource(group, {
    key: `pdf:${resolve(filename)}`,
    title,
    text: markdown,
    kind: 'local',
    visibility: options?.visibility ?? 'private',
    sourceType: 'pdf',
  });
}
