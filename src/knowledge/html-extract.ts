import { randomUUID } from "node:crypto";
import { load } from "cheerio";
import { SEARCH_BUDGET } from "./search-budget.ts";

export type PageSection = Readonly<{ title: string; offset: number }>;
export type PageData = Readonly<{ title: string; url: string; text: string; sections?: readonly PageSection[] }>;

const WINDOW_TARGET = 650;
const WINDOW_MAX = 900;
const WINDOW_SEPARATOR = "\n\n";
type TextWindow = Readonly<{ text: string }>;

function normalize(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function readableText(value: string): string {
  return value.split(/\n+/u).map(normalize).filter(Boolean).join("\n");
}

function parseHtml(html: string): { title: string; text: string; sections: PageSection[] } {
  const document = load(html);
  const title = normalize(document("title").first().text());
  document("script,style,noscript,template,nav,aside,footer,[role=navigation]").remove();
  document("header").filter((_, element) => {
    const node = document(element);
    return node.find("h1").length === 0 && node.closest("article").length === 0;
  }).remove();
  document("form").filter((_, element) => {
    const node = document(element);
    return node.find("main,article").length === 0 && normalize(node.text()).length < 400;
  }).remove();
  const mains = document("main,[role=main]").filter((_, element) => document(element).parents("main,[role=main]").length === 0);
  const articles = document("article").filter((_, element) => document(element).parents("article").length === 0);
  const body = document("body");
  let root = mains.length ? mains : articles.length ? articles : body;
  if (root !== body) {
    const rootLen = normalize(root.text()).length;
    if (rootLen < 40 && normalize(body.text()).length > rootLen) {
      root = body;
    }
  }
  const headings = root.find("h1,h2,h3,h4,h5,h6").filter((_, element) => normalize(document(element).text()).length > 0).slice(0, 100);
  const titles = headings.map((_, element) => normalize(document(element).text()).slice(0, 100)).get();
  const marker = `\uFDD0${randomUUID()}\uFDD1`;
  headings.prepend(marker);
  root.find("br").replaceWith("\n");
  root.find("p,li,h1,h2,h3,h4,h5,h6,pre,blockquote,tr,dd,dt,div,section,article,main,ul,ol,table").each((_, element) => {
    document(element).append("\n");
  });
  root.each((_, element) => {
    document(element).append("\n");
  });
  const lines: string[] = [];
  const sections: PageSection[] = [];
  let length = 0;
  let headingIndex = 0;
  let pending: string[] = [];
  for (const line of root.text().split(/\n+/u)) {
    const parts = line.split(marker);
    const value = normalize(parts.join(""));
    if (value && pending.length) {
      sections.push(...pending.map(headingTitle => ({ title: headingTitle, offset: length })));
      pending = [];
    }
    let prefix = parts[0]!;
    for (const part of parts.slice(1)) {
      const headingTitle = titles[headingIndex++]!;
      if (normalize(part)) {
        const preceding = normalize(prefix);
        const gap = preceding.length > 0 && (/\s$/u.test(prefix) || /^\s/u.test(part)) ? 1 : 0;
        sections.push({ title: headingTitle, offset: length + preceding.length + gap });
      } else {
        pending.push(headingTitle);
      }
      prefix += part;
    }
    if (value) {
      lines.push(value);
      length += value.length + 1;
    }
  }
  return { title, text: lines.join("\n"), sections };
}

function parseAtxHeading(line: string): { level: number; title: string } | undefined {
  let level = 0;
  while (level < line.length && level < 7 && line[level] === "#") level++;
  if (level === 0 || level > 6) return undefined;
  const next = line[level];
  if (next !== " " && next !== "\t") return undefined;
  const headingText = normalize(line.slice(level + 1).replace(/\s+#+\s*$/u, ""));
  return headingText ? { level, title: headingText } : undefined;
}

function parseMarkdown(raw: string, hostname: string): { title: string; text: string; sections: PageSection[] } {
  const text = raw.replace(/\r\n?/gu, "\n");
  const sections: PageSection[] = [];
  let title = "";
  let offset = 0;
  let inFence = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
    } else if (!inFence) {
      const heading = parseAtxHeading(line);
      if (heading) {
        const clipped = heading.title.slice(0, 100);
        if (!title && heading.level === 1) title = clipped;
        if (sections.length < 100) sections.push({ title: clipped, offset });
      }
    }
    offset += line.length + 1;
  }
  return { title: title || hostname, text, sections };
}

export function extractReadablePage(
  raw: string,
  url: string,
  type: "text/html" | "text/plain" | "text/markdown" = "text/html",
): PageData {
  const hostname = new URL(url).hostname;
  if (type === "text/plain") return { title: hostname, url, text: readableText(raw) };
  if (type === "text/markdown") {
    const parsed = parseMarkdown(raw, hostname);
    return {
      title: parsed.title,
      url,
      text: parsed.text,
      ...(parsed.sections.length ? { sections: parsed.sections } : {}),
    };
  }
  const parsed = parseHtml(raw);
  return {
    title: parsed.title || hostname,
    url,
    text: parsed.text,
    ...(parsed.sections.length ? { sections: parsed.sections } : {}),
  };
}

function passageWindows(text: string): readonly TextWindow[] {
  const windows: TextWindow[] = [];
  const breaks = /(?:[。！？](?:["'”’)\]]+)?|[.!?](?:["'”’)\]]+)?(?=\s|$))|\n+/u;
  let start = 0;
  while (start < text.length) {
    while (start < text.length && /\s/u.test(text[start]!)) start++;
    if (start >= text.length) break;
    let end = Math.min(text.length, start + WINDOW_TARGET);
    if (end < text.length) {
      const searchFrom = start + Math.floor(WINDOW_TARGET * 0.55);
      const searchTo = Math.min(text.length, start + WINDOW_MAX);
      const match = breaks.exec(text.slice(searchFrom, searchTo));
      if (match) end = searchFrom + match.index + match[0].length;
      else {
        const space = text.lastIndexOf(" ", searchTo);
        end = space > searchFrom ? space + 1 : searchTo;
      }
    }
    const value = text.slice(start, end).trim();
    if (value) windows.push({ text: value });
    start = Math.max(end, start + 1);
  }
  return windows;
}

function evenlySpaced(total: number, count: number): readonly number[] {
  if (total <= 0) return [];
  if (count >= total) return Array.from({ length: total }, (_, index) => index);
  if (count <= 1) return [total - 1];
  return Array.from({ length: count }, (_, index) => Math.round(index * (total - 1) / (count - 1)));
}

function selectedLength(windows: readonly TextWindow[], selected: ReadonlySet<number>): number {
  let total = 0;
  for (const index of selected) total += windows[index]!.text.length;
  return total + Math.max(0, selected.size - 1) * WINDOW_SEPARATOR.length;
}

function assemble(windows: readonly TextWindow[], selected: ReadonlySet<number>, limit: number): string {
  let output = "";
  for (const index of [...selected].sort((left, right) => left - right)) {
    const separator = output ? WINDOW_SEPARATOR : "";
    const room = limit - output.length - separator.length;
    if (room <= 0) break;
    const text = windows[index]!.text.slice(0, room).trimEnd();
    if (text) output += separator + text;
  }
  return output;
}

export function selectPublicExcerpt(page: PageData, _question: string, maxChars = SEARCH_BUDGET.excerptChars): string {
  const text = page.text.trim();
  if (text.length <= maxChars) return text;
  const windows = passageWindows(text);
  if (windows.length === 0) return "";
  const coverageCount = Math.max(1, Math.ceil(maxChars / 3 / WINDOW_TARGET));
  const selected = new Set(evenlySpaced(windows.length, coverageCount));
  const fits = (index: number): boolean => selectedLength(windows, selected) + WINDOW_SEPARATOR.length + windows[index]!.text.length <= maxChars;
  const distributed = evenlySpaced(windows.length, Math.max(coverageCount, Math.ceil(maxChars / WINDOW_TARGET)));
  for (const index of distributed) {
    if (!selected.has(index) && fits(index)) selected.add(index);
  }
  return assemble(windows, selected, maxChars);
}
