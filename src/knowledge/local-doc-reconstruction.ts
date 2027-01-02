import { extractHeading } from './chunk-fts.ts';
import type { DocumentSection } from './document-reader.ts';
import { SEARCH_BUDGET } from './search-budget.ts';
import { DEFAULT_CHUNK_HEADING } from './store-helpers.ts';

export function reconstructMarkdownWithSections(
  chunkRows: readonly Record<string, unknown>[],
): { text: string; sections: DocumentSection[] } {
  const parts: string[] = [];
  const sections: DocumentSection[] = [];
  let offset = 0;
  let lastHeading: string | undefined;
  for (const row of chunkRows) {
    const heading = extractHeading(String(row.locator));
    const chunkText = String(row.text);
    const prefix = parts.length > 0 ? '\n\n' : '';
    offset += prefix.length;
    if (heading && heading !== lastHeading) {
      lastHeading = heading;
      sections.push({ title: heading, offset });
      const header = chunkText.startsWith('# ') ? '' : `# ${heading}\n\n`;
      parts.push(`${prefix}${header}${chunkText}`);
      offset += header.length + chunkText.length;
    } else {
      parts.push(`${prefix}${chunkText}`);
      offset += chunkText.length;
    }
  }
  return { text: parts.join(''), sections };
}

export function buildBoundedLocalDocument(
  chunkRows: readonly Record<string, unknown>[],
  resolveFallbackSections: (text: string) => readonly DocumentSection[],
): {
  text: string;
  sections: DocumentSection[];
  totalChars: number;
  truncated: boolean;
} {
  const { text: fullText, sections: rawSections } = reconstructMarkdownWithSections(chunkRows);
  const totalChars = fullText.length;
  const truncated = totalChars > SEARCH_BUDGET.documentMaxChars;
  const text = truncated ? fullText.slice(0, SEARCH_BUDGET.documentMaxChars) : fullText;
  const hasExplicitChunkHeading = rawSections.length >= 2
    || (rawSections.length === 1 && rawSections[0]!.title !== DEFAULT_CHUNK_HEADING);
  const resolvedSections = hasExplicitChunkHeading ? rawSections : resolveFallbackSections(text);
  const sections = (resolvedSections.length > 0 ? resolvedSections : rawSections)
    .filter(section => section.offset < text.length);
  return { text, sections, totalChars, truncated };
}
