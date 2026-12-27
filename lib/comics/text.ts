/**
 * Безопасный разбор текста hosted-глав (markdown/plain) на блоки для рендера
 * React-элементами: без dangerouslySetInnerHTML и без сырого HTML.
 */

import type { ComicTextBlock } from './types';

const DIVIDER_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;
const HEADING_RE = /^(#{1,6})\s+(\S.*)$/;
const UL_RE = /^[-*+]\s+(\S.*)$/;
const OL_RE = /^\d{1,4}[.)]\s+(\S.*)$/;

function parseList(lines: string[]): { ordered: boolean; items: string[] } | null {
  const items: string[] = [];
  let ordered: boolean | null = null;
  for (const line of lines) {
    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul) {
      if (ordered === true) return null;
      ordered = false;
      items.push(ul[1].trim());
      continue;
    }
    if (ol) {
      if (ordered === false) return null;
      ordered = true;
      items.push(ol[1].trim());
      continue;
    }
    return null;
  }
  if (ordered === null || !items.length) return null;
  return { ordered, items };
}

/** Текст главы → блоки. Пустой/пробельный текст → []. */
export function parseComicText(content: string, format: 'markdown' | 'plain'): ComicTextBlock[] {
  const normalized = content.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const chunks = normalized
    .split(/\n{2,}/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  const blocks: ComicTextBlock[] = [];
  for (const chunk of chunks) {
    const lines = chunk.split('\n').map((line) => line.trim());
    if (format === 'plain') {
      blocks.push({ type: 'paragraph', text: lines.filter(Boolean).join(' ') });
      continue;
    }

    if (lines.length === 1 && DIVIDER_RE.test(lines[0])) {
      blocks.push({ type: 'divider' });
      continue;
    }

    const heading = HEADING_RE.exec(chunk);
    if (heading && lines.length === 1) {
      const level = Math.min(6, Math.max(2, heading[1].length));
      blocks.push({ type: 'heading', level, text: heading[2].trim() });
      continue;
    }

    if (lines.every((line) => line.startsWith('>'))) {
      const quote: string[] = [];
      for (const line of lines) {
        const text = line.replace(/^>\s?/, '').trim();
        if (text) quote.push(text);
      }
      if (quote.length) blocks.push({ type: 'quote', text: quote.join(' ') });
      continue;
    }

    const list = parseList(lines);
    if (list) {
      blocks.push({ type: 'list', ordered: list.ordered, items: list.items });
      continue;
    }

    blocks.push({ type: 'paragraph', text: lines.filter(Boolean).join(' ') });
  }
  return blocks;
}
