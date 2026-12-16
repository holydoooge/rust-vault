import { tGlobal } from "./i18n/core";

export type JsonAstNode =
  | { kind: "object"; entries: Array<{ key: string; keyRaw: string; value: JsonAstNode }> }
  | { kind: "array"; items: JsonAstNode[] }
  | { kind: "string"; value: string; raw: string }
  | { kind: "number"; raw: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" };

export class JsonSyntaxError extends Error {
  readonly line: number;
  readonly column: number;
  readonly position: number;

  constructor(message: string, position: number, line: number, column: number) {
    super(tGlobal("json.posSuffix", { message, line, column }));
    this.name = "JsonSyntaxError";
    this.position = position;
    this.line = line;
    this.column = column;
  }
}

function lineColAt(src: string, pos: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(pos, src.length));
  let line = 1;
  let column = 1;
  for (let i = 0; i < clamped; i++) {
    const ch = src.charCodeAt(i);
    if (ch === 0x0a) {
      line += 1;
      column = 1;
    } else if (ch === 0x0d) {
      if (src.charCodeAt(i + 1) !== 0x0a) {
        line += 1;
        column = 1;
      }
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

const MAX_JSON_DEPTH = 512;

export function parseStrictJsonLossless(src: string): JsonAstNode {
  let i = 0;
  const len = src.length;

  function fail(message: string, pos = i): never {
    const { line, column } = lineColAt(src, pos);
    throw new JsonSyntaxError(message, pos, line, column);
  }

  const skipWs = () => {
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const parseString = (): { kind: "string"; value: string; raw: string } => {
    const start = i;
    if (src.charCodeAt(i) !== 0x22) {
      fail(tGlobal("json.expectString"));
    }
    i += 1;
    let decoded = "";
    let closed = false;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 0x22) {
        i += 1;
        closed = true;
        break;
      }
      if (c < 0x20) {
        fail(tGlobal("json.unescapedControl"));
      }
      if (c === 0x5c) {
        i += 1;
        if (i >= len) {
          fail(tGlobal("json.incompleteEscape"));
        }
        const esc = src.charCodeAt(i);
        switch (esc) {
          case 0x22:
            decoded += '"';
            i += 1;
            break;
          case 0x5c:
            decoded += "\\";
            i += 1;
            break;
          case 0x2f:
            decoded += "/";
            i += 1;
            break;
          case 0x62:
            decoded += "\b";
            i += 1;
            break;
          case 0x66:
            decoded += "\f";
            i += 1;
            break;
          case 0x6e:
            decoded += "\n";
            i += 1;
            break;
          case 0x72:
            decoded += "\r";
            i += 1;
            break;
          case 0x74:
            decoded += "\t";
            i += 1;
            break;
          case 0x75: {
            if (i + 4 >= len) {
              fail(tGlobal("json.unicodeLength"));
            }
            for (let k = 1; k <= 4; k++) {
              if (!isHexDigit(src.charCodeAt(i + k))) {
                fail(tGlobal("json.unicodeHex"), i + k);
              }
            }
            const codeUnit = parseInt(src.slice(i + 1, i + 5), 16);
            decoded += String.fromCharCode(codeUnit);
            i += 5;
            break;
          }
          default:
            fail(tGlobal("json.invalidEscape", { ch: src[i] }));
        }
      } else {
        decoded += src[i];
        i += 1;
      }
    }
    if (!closed) {
      fail(tGlobal("json.unterminatedString"), start);
    }
    return {
      kind: "string",
      value: decoded,
      raw: src.slice(start, i),
    };
  };

  const parseNumber = (): { kind: "number"; raw: string } => {
    const start = i;
    if (src.charCodeAt(i) === 0x2d) {
      i += 1;
    }
    if (i >= len) {
      fail(tGlobal("json.incompleteNumber"));
    }
    const first = src.charCodeAt(i);
    if (first === 0x30) {
      i += 1;
      if (i < len) {
        const next = src.charCodeAt(i);
        if (next >= 0x30 && next <= 0x39) {
          fail(tGlobal("json.leadingZero"));
        }
      }
    } else if (first >= 0x31 && first <= 0x39) {
      i += 1;
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) i += 1;
        else break;
      }
    } else {
      fail(tGlobal("json.invalidNumber"));
    }

    if (i < len && src.charCodeAt(i) === 0x2e) {
      i += 1;
      if (i >= len || src.charCodeAt(i) < 0x30 || src.charCodeAt(i) > 0x39) {
        fail(tGlobal("json.fractionDigit"));
      }
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) i += 1;
        else break;
      }
    }

    if (i < len && (src.charCodeAt(i) === 0x65 || src.charCodeAt(i) === 0x45)) {
      i += 1;
      if (i < len && (src.charCodeAt(i) === 0x2b || src.charCodeAt(i) === 0x2d)) {
        i += 1;
      }
      if (i >= len || src.charCodeAt(i) < 0x30 || src.charCodeAt(i) > 0x39) {
        fail(tGlobal("json.exponentDigit"));
      }
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) i += 1;
        else break;
      }
    }

    return {
      kind: "number",
      raw: src.slice(start, i),
    };
  };

  const parseValue = (depth: number): JsonAstNode => {
    if (depth > MAX_JSON_DEPTH) {
      fail(tGlobal("json.maxDepth", { max: MAX_JSON_DEPTH }));
    }
    skipWs();
    if (i >= len) {
      fail(tGlobal("json.unexpectedEnd"));
    }
    const c = src.charCodeAt(i);
    if (c === 0x7b) {
      return parseObject(depth + 1);
    }
    if (c === 0x5b) {
      return parseArray(depth + 1);
    }
    if (c === 0x22) {
      return parseString();
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      return parseNumber();
    }
    if (src.startsWith("true", i)) {
      i += 4;
      return { kind: "boolean", value: true };
    }
    if (src.startsWith("false", i)) {
      i += 5;
      return { kind: "boolean", value: false };
    }
    if (src.startsWith("null", i)) {
      i += 4;
      return { kind: "null" };
    }
    fail(tGlobal("json.unexpectedChar", { ch: src[i] }));
  };

  const parseObject = (depth: number): JsonAstNode => {
    i += 1; // '{'
    skipWs();
    const entries: Array<{ key: string; keyRaw: string; value: JsonAstNode }> = [];
    if (i < len && src.charCodeAt(i) === 0x7d) {
      i += 1;
      return { kind: "object", entries };
    }
    while (true) {
      skipWs();
      if (i >= len) {
        fail(tGlobal("json.objectMissingClose"));
      }
      if (src.charCodeAt(i) !== 0x22) {
        fail(tGlobal("json.objectKeyQuotes"));
      }
      const keyNode = parseString();
      skipWs();
      if (i >= len || src.charCodeAt(i) !== 0x3a) {
        fail(tGlobal("json.objectMissingColon"));
      }
      i += 1;
      const valueNode = parseValue(depth);
      entries.push({ key: keyNode.value, keyRaw: keyNode.raw, value: valueNode });
      skipWs();
      if (i >= len) {
        fail(tGlobal("json.objectMissingClose"));
      }
      const sep = src.charCodeAt(i);
      if (sep === 0x7d) {
        i += 1;
        return { kind: "object", entries };
      }
      if (sep === 0x2c) {
        i += 1;
        continue;
      }
      fail(tGlobal("json.objectMissingComma"));
    }
  };

  const parseArray = (depth: number): JsonAstNode => {
    i += 1; // '['
    skipWs();
    const items: JsonAstNode[] = [];
    if (i < len && src.charCodeAt(i) === 0x5d) {
      i += 1;
      return { kind: "array", items };
    }
    while (true) {
      const item = parseValue(depth);
      items.push(item);
      skipWs();
      if (i >= len) {
        fail(tGlobal("json.arrayMissingClose"));
      }
      const sep = src.charCodeAt(i);
      if (sep === 0x5d) {
        i += 1;
        return { kind: "array", items };
      }
      if (sep === 0x2c) {
        i += 1;
        continue;
      }
      fail(tGlobal("json.arrayMissingComma"));
    }
  };

  const root = parseValue(0);
  skipWs();
  if (i < len) {
    fail(tGlobal("json.trailingChar", { ch: src[i] }));
  }
  return root;
}

export function formatJsonAst(node: JsonAstNode, indentSpaces = 2, depth = 0): string {
  switch (node.kind) {
    case "string":
      return node.raw;
    case "number":
      return node.raw;
    case "boolean":
      return node.value ? "true" : "false";
    case "null":
      return "null";
    case "array": {
      if (node.items.length === 0) return "[]";
      const childIndent = " ".repeat(indentSpaces * (depth + 1));
      const closeIndent = " ".repeat(indentSpaces * depth);
      const rendered = node.items.map(
        (item) => `${childIndent}${formatJsonAst(item, indentSpaces, depth + 1)}`
      );
      return `[\n${rendered.join(",\n")}\n${closeIndent}]`;
    }
    case "object": {
      if (node.entries.length === 0) return "{}";
      const childIndent = " ".repeat(indentSpaces * (depth + 1));
      const closeIndent = " ".repeat(indentSpaces * depth);
      const rendered = node.entries.map(
        (entry) =>
          `${childIndent}${entry.keyRaw}: ${formatJsonAst(entry.value, indentSpaces, depth + 1)}`
      );
      return `{\n${rendered.join(",\n")}\n${closeIndent}}`;
    }
  }
}

export function formatJsonLossless(src: string, indentSpaces = 2): string {
  const ast = parseStrictJsonLossless(src);
  return formatJsonAst(ast, indentSpaces);
}

export function validateStrictJson(
  src: string
): { ok: true; ast: JsonAstNode } | { ok: false; message: string; line: number; column: number } {
  try {
    const ast = parseStrictJsonLossless(src);
    return { ok: true, ast };
  } catch (err) {
    if (err instanceof JsonSyntaxError) {
      return { ok: false, message: err.message, line: err.line, column: err.column };
    }
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      line: 1,
      column: 1,
    };
  }
}
