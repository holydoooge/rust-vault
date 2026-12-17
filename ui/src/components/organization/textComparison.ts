import type { TextReadResponse } from "../../types";

type Text = Pick<TextReadResponse, "content" | "encoding" | "lossy">;
const MAX_CHARS = 32_768;

// Only the excerpt around the first change is rendered. Scan the complete
// decoded strings before truncating, including line-ending and whitespace edits.
function firstChange(a: string, b: string) {
  let at = 0, line = 1, previous = 0, current = 0;
  const len = Math.min(a.length, b.length);
  while (at < len && a.charCodeAt(at) === b.charCodeAt(at)) {
    const code = a.charCodeAt(at);
    if (code === 10 || (code === 13 && a.charCodeAt(at + 1) !== 10)) {
      line++;
      previous = current;
      current = at + 1;
    }
    at++;
  }
  if (at === a.length && at === b.length) return null;
  // Two different supplementary characters can share the first UTF-16 unit.
  if (at && isHighSurrogate(a.charCodeAt(at - 1))) at--;
  return { at, line, previous };
}

const isHighSurrogate = (value: number) => value >= 0xd800 && value <= 0xdbff;

export function textExcerpts(a: Text | null, b: Text | null) {
  const change = a && b && !a.lossy && !b.lossy ? firstChange(a.content, b.content) : undefined;
  return [a, b].map(text => {
    if (!text) return null;
    const { content, encoding, lossy } = text;
    let start = change ? Math.max(change.previous, change.at - 72) : 0;
    if (start && isHighSurrogate(content.charCodeAt(start - 1))) start--;
    let end = Math.min(content.length, start + MAX_CHARS);
    if (end < content.length && isHighSurrogate(content.charCodeAt(end - 1))) end--;
    const at = change?.at ?? end;
    const next = at + (isHighSurrogate(content.charCodeAt(at)) ? 2 : 1);
    return {
      encoding, lossy, same: change === null, line: change?.line,
      prefix: start > 0, suffix: end < content.length,
      before: content.slice(start, at), mark: change ? content.slice(at, next) : "", after: content.slice(next, end),
    };
  });
}

export type TextExcerpt = ReturnType<typeof textExcerpts>[number];
