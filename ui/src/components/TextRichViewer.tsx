import React, { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ChevronRight,
  ChevronDown,
  ChevronsUpDown,
  ChevronsDownUp,
  Copy,
  Check,
  Search,
  ArrowUpDown,
  ShieldAlert,
  Eye,
  EyeOff,
  WrapText,
  Minus,
  Plus,
  AlertCircle,
} from "lucide-react";
import { highlightCodeHtml, type TextFormatInfo } from "../textFormats";
import { formatJsonAst, parseStrictJsonLossless, type JsonAstNode } from "../jsonFormat";
import { useI18n } from "../i18n";

interface TextRichViewerProps {
  content: string;
  format: TextFormatInfo;
}

export const TextRichViewer: React.FC<TextRichViewerProps> = ({ content, format }) => {
  switch (format.viewKind) {
    case "markdown":
      return <MarkdownViewer content={content} />;
    case "json":
      return <JsonTreeViewer content={content} allowComments={format.label === "JSONC"} />;
    case "csv":
      return <CsvTableViewer content={content} delimiter={format.delimiter ?? ","} />;
    case "html":
      return <HtmlSandboxViewer content={content} />;
    case "log":
      return <LogViewer content={content} />;
    case "kv":
      return <KvConfigViewer content={content} label={format.label} />;
    case "code":
      return <CodeHighlightViewer content={content} lang={format.hljsLang} label={format.label} />;
    case "plain":
    default:
      return <PlainReadingViewer content={content} label={format.label} />;
  }
};

// ---------------- 1. Markdown Viewer (with syntax-highlighted code blocks) ----------------

const MarkdownViewer: React.FC<{ content: string }> = ({ content }) => {
  const { t } = useI18n();
  if (!content.trim()) {
    return (
      <div className="w-full h-full flex items-center justify-center rounded-2xl bg-zinc-900/90 border border-zinc-800 text-sm text-zinc-500">
        {t("rich.emptyMarkdown")}
      </div>
    );
  }

  return (
    <div className="w-full h-full overflow-y-auto rounded-2xl bg-zinc-900/90 border border-zinc-800 px-8 py-7 shadow-2xl">
      <article className="md-prose">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a: ({ node: _node, ...props }) => (
              <a {...props} target="_blank" rel="noopener noreferrer" />
            ),
            code: ({ node: _node, className, children, ...props }) => {
              const match = /language-(\w+)/.exec(className || "");
              const raw = String(children).replace(/\n$/, "");
              const isBlock = Boolean(match) || raw.includes("\n");
              if (!isBlock) {
                return (
                  <code className={className} {...props}>
                    {children}
                  </code>
                );
              }
              const highlighted = highlightCodeHtml(raw, match?.[1]);
              return (
                <code
                  className={`hljs ${className ?? ""}`}
                  dangerouslySetInnerHTML={{ __html: highlighted }}
                />
              );
            },
          }}
        >
          {content}
        </ReactMarkdown>
      </article>
    </div>
  );
};

// ---------------- 2. Interactive Collapsible JSON Tree Viewer ----------------

function stripJsonComments(src: string): string {
  // Minimal JSONC comment stripper respecting quoted strings
  let out = "";
  let inStr = false;
  let escape = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inStr) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

const JsonNode: React.FC<{
  keyName?: string;
  node: JsonAstNode;
  depth: number;
  expandSignal: number;
  defaultOpenDepth: number;
}> = ({ keyName, node, depth, expandSignal, defaultOpenDepth }) => {
  const { t } = useI18n();
  const isArray = node.kind === "array";
  const isObj = node.kind === "object";
  const isBranch = isArray || isObj;

  const [open, setOpen] = useState(depth < defaultOpenDepth);

  React.useEffect(() => {
    if (expandSignal > 0) setOpen(true);
    if (expandSignal < 0) setOpen(depth === 0);
  }, [expandSignal, depth]);

  if (!isBranch) {
    let valEl: React.ReactNode;
    if (node.kind === "string") {
      valEl = <span className="text-emerald-300 break-all">"{node.value}"</span>;
    } else if (node.kind === "number") {
      valEl = <span className="text-amber-300">{node.raw}</span>;
    } else if (node.kind === "boolean") {
      valEl = <span className="text-sky-400">{String(node.value)}</span>;
    } else {
      valEl = <span className="text-zinc-500 italic">null</span>;
    }

    return (
      <div className="font-mono text-[13px] leading-6 pl-5 flex items-start gap-1.5 hover:bg-zinc-800/40 rounded px-1">
        {keyName !== undefined && (
          <span className="text-violet-300 shrink-0">"{keyName}":</span>
        )}
        {valEl}
      </div>
    );
  }

  const count = isArray ? node.items.length : node.entries.length;
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";

  return (
    <div className="font-mono text-[13px] leading-6">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 hover:bg-zinc-800/50 rounded px-1 py-0.5 text-left w-full cursor-pointer"
      >
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        )}
        {keyName !== undefined && (
          <span className="text-violet-300">"{keyName}":</span>
        )}
        <span className="text-zinc-400">{openBracket}</span>
        {!open && (
          <>
            <span className="text-xs text-zinc-500 px-1.5">
              {isArray ? t("rich.jsonItems", { count }) : t("rich.jsonKeys", { count })}
            </span>
            <span className="text-zinc-400">{closeBracket}</span>
          </>
        )}
      </button>

      {open && (
        <div className="pl-5 border-l border-zinc-800/80 ml-2">
          {count === 0 ? (
            <div className="text-zinc-600 text-xs pl-4 italic">{t("common.empty")}</div>
          ) : isArray ? (
            node.items.map((item, idx) => (
              <JsonNode
                key={idx}
                node={item}
                depth={depth + 1}
                expandSignal={expandSignal}
                defaultOpenDepth={defaultOpenDepth}
              />
            ))
          ) : (
            node.entries.map((entry, idx) => (
              <JsonNode
                key={`${entry.key}-${idx}`}
                keyName={entry.key}
                node={entry.value}
                depth={depth + 1}
                expandSignal={expandSignal}
                defaultOpenDepth={defaultOpenDepth}
              />
            ))
          )}
          <div className="text-zinc-400 pl-1">{closeBracket}</div>
        </div>
      )}
    </div>
  );
};

const JsonTreeViewer: React.FC<{ content: string; allowComments?: boolean }> = ({
  content,
  allowComments = false,
}) => {
  const { t } = useI18n();
  const [expandSignal, setExpandSignal] = useState(0);
  const [copied, setCopied] = useState(false);

  const parsed = useMemo(() => {
    try {
      const normalized = content.replace(/^\uFEFF/, "");
      const cleaned = allowComments ? stripJsonComments(normalized) : normalized;
      return { ok: true as const, ast: parseStrictJsonLossless(cleaned) };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  }, [content, allowComments]);

  const handleCopyPretty = async () => {
    const text = parsed.ok ? formatJsonAst(parsed.ast, 2) : content;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  if (!parsed.ok) {
    return (
      <div className="w-full h-full flex flex-col gap-3">
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-2.5 text-xs text-amber-200 flex items-center gap-2 shrink-0">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{t("rich.jsonParseFallback", { error: parsed.error })}</span>
        </div>
        <div className="flex-1 min-h-0">
          <CodeHighlightViewer content={content} lang="json" label={t("rich.jsonRawLabel")} />
        </div>
      </div>
    );
  }

  return (
    <div className="w-full h-full flex flex-col rounded-2xl bg-zinc-900/90 border border-zinc-800 overflow-hidden shadow-2xl">
      <div className="@container/tools px-4 py-2.5 border-b border-zinc-800 bg-zinc-950/60 flex items-center justify-between gap-2 shrink-0">
        <span className="text-xs text-zinc-400 truncate" title={t("rich.jsonTreeHint")}>
          <span className="@min-[45rem]/tools:hidden">JSON</span>
          <span className="hidden @min-[45rem]/tools:inline">{t("rich.jsonTreeHint")}</span>
        </span>
        <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
          <button
            type="button"
            title={t("rich.expandAll")}
            aria-label={t("rich.expandAll")}
            onClick={() => setExpandSignal((s) => (s > 0 ? s + 1 : 1))}
            className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 cursor-pointer"
          >
            <ChevronsUpDown className="size-3.5 @min-[26rem]/tools:hidden" />
            <span className="hidden @min-[26rem]/tools:inline">{t("rich.expandAll")}</span>
          </button>
          <button
            type="button"
            title={t("rich.collapseAll")}
            aria-label={t("rich.collapseAll")}
            onClick={() => setExpandSignal((s) => (s < 0 ? s - 1 : -1))}
            className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 cursor-pointer"
          >
            <ChevronsDownUp className="size-3.5 @min-[26rem]/tools:hidden" />
            <span className="hidden @min-[26rem]/tools:inline">{t("rich.collapseAll")}</span>
          </button>
          <button
            type="button"
            title={t("rich.copyFormattedJson")}
            aria-label={copied ? t("common.copied") : t("rich.copyFormattedJson")}
            onClick={handleCopyPretty}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span className="hidden @min-[26rem]/tools:inline">{copied ? t("common.copied") : t("rich.copyFormattedJson")}</span>
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-auto p-5">
        <JsonNode
          node={parsed.ast}
          depth={0}
          expandSignal={expandSignal}
          defaultOpenDepth={3}
        />
      </div>
    </div>
  );
};

// ---------------- 3. RFC 4180 CSV / TSV Interactive Table Viewer ----------------

function parseDelimitedText(src: string, delimiter: "," | "\t"): string[][] {
  const text = src.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

const CsvTableViewer: React.FC<{ content: string; delimiter: "," | "\t" }> = ({
  content,
  delimiter,
}) => {
  const { t, locale } = useI18n();
  const [filter, setFilter] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);

  const { headers, bodyRows } = useMemo(() => {
    const all = parseDelimitedText(content, delimiter);
    if (all.length === 0) return { headers: [] as string[], bodyRows: [] as string[][] };
    const maxCols = Math.max(...all.map((r) => r.length));
    const pad = (r: string[]) =>
      r.length < maxCols ? [...r, ...Array(maxCols - r.length).fill("")] : r;
    return {
      headers: pad(all[0]),
      bodyRows: all.slice(1).map(pad),
    };
  }, [content, delimiter]);

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let list = q
      ? bodyRows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
      : [...bodyRows];

    if (sortCol !== null) {
      list.sort((a, b) => {
        const av = a[sortCol] ?? "";
        const bv = b[sortCol] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        const cmp =
          av !== "" && bv !== "" && !Number.isNaN(an) && !Number.isNaN(bn)
            ? an - bn
            : av.localeCompare(bv, locale);
        return sortAsc ? cmp : -cmp;
      });
    }
    return list;
  }, [bodyRows, filter, sortCol, sortAsc, locale]);

  const toggleSort = (colIdx: number) => {
    if (sortCol === colIdx) {
      setSortAsc((v) => !v);
    } else {
      setSortCol(colIdx);
      setSortAsc(true);
    }
  };

  return (
    <div className="@container w-full h-full flex flex-col rounded-2xl bg-zinc-900/90 border border-zinc-800 overflow-hidden shadow-2xl">
      <div className="px-4 py-2.5 border-b border-zinc-800 bg-zinc-950/60 flex flex-col @min-[26rem]:flex-row @min-[26rem]:items-center justify-between gap-2 shrink-0">
        <div className="text-xs text-zinc-400">
          {t("rich.csvStats", {
            filtered: filteredRows.length,
            total: bodyRows.length,
            cols: headers.length,
          })}
        </div>
        <div className="relative min-w-0 @min-[26rem]:w-60">
          <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            aria-label={t("rich.csvFilterPlaceholder")}
            placeholder={t("rich.csvFilterPlaceholder")}
            className="w-full rounded-lg bg-zinc-900 border border-zinc-800 focus:border-emerald-500/60 outline-none pl-8 pr-3 py-1 text-xs text-zinc-100"
          />
        </div>
      </div>

      {headers.length === 0 ? (
        <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
          {t("rich.emptyCsv")}
        </div>
      ) : (
        <div className="flex-1 overflow-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-zinc-950 text-zinc-200 border-b border-zinc-800">
              <tr>
                <th className="py-2.5 px-3 font-mono text-zinc-500 border-r border-zinc-800/80 w-12 text-right">
                  #
                </th>
                {headers.map((h, i) => (
                  <th
                    key={i}
                    onClick={() => toggleSort(i)}
                    className="py-2.5 px-3 font-medium border-r border-zinc-800/60 hover:bg-zinc-900 cursor-pointer whitespace-nowrap select-none"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {h || t("rich.colN", { n: i + 1 })}
                      <ArrowUpDown
                        className={`w-3 h-3 ${
                          sortCol === i ? "text-emerald-400" : "text-zinc-600"
                        }`}
                      />
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {filteredRows.slice(0, 5000).map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-zinc-800/40">
                  <td className="py-2 px-3 font-mono text-zinc-600 border-r border-zinc-800/60 text-right">
                    {rIdx + 1}
                  </td>
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      className="py-2 px-3 text-zinc-200 border-r border-zinc-800/40 max-w-xs truncate"
                      title={cell}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {filteredRows.length > 5000 && (
            <div className="py-3 text-center text-xs text-zinc-500">
              {t("rich.csvTruncated")}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ---------------- 4. Sandboxed HTML Visual Preview (Zero-Script XSS-Safe) ----------------

const HtmlSandboxViewer: React.FC<{ content: string }> = ({ content }) => {
  const { t } = useI18n();
  return (
    <div className="w-full h-full flex flex-col rounded-2xl bg-zinc-900/90 border border-zinc-800 overflow-hidden shadow-2xl">
      <div className="px-4 py-2 border-b border-zinc-800 bg-zinc-950/70 flex items-center gap-2 text-xs text-amber-300/90 shrink-0">
        <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
        <span>{t("rich.htmlSandboxHint")}</span>
      </div>
      <iframe
        title={t("rich.htmlSandboxTitle")}
        sandbox=""
        srcDoc={content}
        className="flex-1 w-full bg-white"
      />
    </div>
  );
};

// ---------------- 5. Structured Log Viewer ----------------

type LogLevel = "ALL" | "ERROR" | "WARN" | "INFO" | "DEBUG";

function classifyLogLine(line: string): Exclude<LogLevel, "ALL"> | "OTHER" {
  const upper = line.toUpperCase();
  if (/\b(ERROR|FATAL|CRITICAL|PANIC|EXCEPTION)\b/.test(upper) || upper.includes("[ERR]")) {
    return "ERROR";
  }
  if (/\b(WARN|WARNING)\b/.test(upper)) return "WARN";
  if (/\bINFO\b/.test(upper)) return "INFO";
  if (/\b(DEBUG|TRACE)\b/.test(upper)) return "DEBUG";
  return "OTHER";
}

const LogViewer: React.FC<{ content: string }> = ({ content }) => {
  const { t } = useI18n();
  const [level, setLevel] = useState<LogLevel>("ALL");
  const [query, setQuery] = useState("");

  const parsedLines = useMemo(() => {
    const raw = content.split(/\r?\n/);
    return raw.map((text, idx) => ({
      num: idx + 1,
      text,
      level: classifyLogLine(text),
    }));
  }, [content]);

  const counts = useMemo(() => {
    const c = { ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0 };
    for (const l of parsedLines) {
      if (l.level in c) c[l.level as keyof typeof c]++;
    }
    return c;
  }, [parsedLines]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return parsedLines.filter((l) => {
      if (level !== "ALL" && l.level !== level) return false;
      if (q && !l.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [parsedLines, level, query]);

  return (
    <div className="w-full h-full flex flex-col rounded-2xl bg-zinc-950 border border-zinc-800 overflow-hidden shadow-2xl">
      <div className="px-4 py-2.5 border-b border-zinc-800 bg-zinc-900/70 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
          {(
            [
              { k: "ALL", label: t("rich.logAll", { count: parsedLines.length }) },
              { k: "ERROR", label: `ERROR (${counts.ERROR})` },
              { k: "WARN", label: `WARN (${counts.WARN})` },
              { k: "INFO", label: `INFO (${counts.INFO})` },
              { k: "DEBUG", label: `DEBUG (${counts.DEBUG})` },
            ] as const
          ).map((item) => (
            <button
              key={item.k}
              type="button"
              onClick={() => setLevel(item.k)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                level === item.k
                  ? item.k === "ERROR"
                    ? "bg-rose-500/20 text-rose-300 border border-rose-500/35"
                    : item.k === "WARN"
                      ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
                      : "bg-emerald-500/20 text-emerald-300 border border-emerald-500/35"
                  : "bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="relative w-56 max-w-full">
          <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("rich.logFilterPlaceholder")}
            placeholder={t("rich.logFilterPlaceholder")}
            className="w-full rounded-lg bg-zinc-950 border border-zinc-800 focus:border-emerald-500/60 outline-none pl-8 pr-3 py-1 text-xs text-zinc-100"
          />
        </div>
      </div>

      <div className="flex-1 overflow-auto font-mono text-xs leading-6 p-3">
        {visible.slice(0, 10000).map((l) => (
          <div
            key={l.num}
            className={`flex gap-3 px-2 rounded hover:bg-zinc-900/90 ${
              l.level === "ERROR"
                ? "bg-rose-500/8 text-rose-300"
                : l.level === "WARN"
                  ? "bg-amber-500/8 text-amber-200"
                  : l.level === "INFO"
                    ? "text-zinc-200"
                    : l.level === "DEBUG"
                      ? "text-zinc-500"
                      : "text-zinc-300"
            }`}
          >
            <span className="select-none text-zinc-600 w-10 text-right shrink-0">{l.num}</span>
            <span className="whitespace-pre-wrap break-all flex-1">{l.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
};

// ---------------- 6. INI / ENV / Properties Structured Config Viewer ----------------

interface KvSection {
  title: string;
  entries: { key: string; value: string; sensitive: boolean }[];
}

function parseKvConfig(content: string, defaultTitle: string): KvSection[] {
  const sections: KvSection[] = [];
  let current: KvSection = { title: defaultTitle, entries: [] };

  const isSensitiveKey = (k: string) =>
    /(PASS|SECRET|TOKEN|API_?KEY|PRIVATE|CREDENTIAL|AUTH|PWD)/i.test(k);

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      if (current.entries.length > 0) sections.push(current);
      current = { title: line.slice(1, -1).trim(), entries: [] };
      continue;
    }
    const clean = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = clean.indexOf("=");
    const colonIdx = clean.indexOf(":");
    const sepIdx = eqIdx >= 0 ? eqIdx : colonIdx;
    if (sepIdx > 0) {
      const key = clean.slice(0, sepIdx).trim();
      let value = clean.slice(sepIdx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      current.entries.push({ key, value, sensitive: isSensitiveKey(key) });
    }
  }
  if (current.entries.length > 0 || sections.length === 0) {
    sections.push(current);
  }
  return sections;
}

const KvConfigViewer: React.FC<{ content: string; label: string }> = ({ content, label }) => {
  const { t } = useI18n();
  const defaultSectionTitle = t("rich.kvDefaultSection");
  const sections = useMemo(
    () => parseKvConfig(content, defaultSectionTitle),
    [content, defaultSectionTitle]
  );
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const copyVal = async (id: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="w-full h-full overflow-y-auto rounded-2xl bg-zinc-900/90 border border-zinc-800 p-6 space-y-5 shadow-2xl">
      <div className="flex items-center justify-between text-xs text-zinc-400">
        <span>{t("rich.kvHeader", { label })}</span>
      </div>
      {sections.map((sec, sIdx) => (
        <div
          key={`${sec.title}-${sIdx}`}
          className="rounded-xl border border-zinc-800 bg-zinc-950/70 overflow-hidden"
        >
          <div className="px-4 py-2 bg-zinc-900/80 border-b border-zinc-800 text-xs font-semibold text-emerald-300 font-mono">
            [{sec.title}]
          </div>
          {sec.entries.length === 0 ? (
            <div className="px-4 py-4 text-xs text-zinc-500">{t("rich.kvEmpty")}</div>
          ) : (
            <div className="divide-y divide-zinc-800/60">
              {sec.entries.map((item, idx) => {
                const id = `${sIdx}-${idx}`;
                const show = !item.sensitive || Boolean(revealed[id]);
                return (
                  <div
                    key={id}
                    className="px-4 py-2.5 flex items-center justify-between gap-4 hover:bg-zinc-900/50 text-xs"
                  >
                    <code className="text-violet-300 font-mono shrink-0">{item.key}</code>
                    <div className="flex items-center gap-2 min-w-0">
                      <code className="text-zinc-200 font-mono truncate max-w-md">
                        {show ? item.value || t("common.emptyParen") : "••••••••••••"}
                      </code>
                      {item.sensitive && (
                        <button
                          type="button"
                          onClick={() =>
                            setRevealed((prev) => ({ ...prev, [id]: !prev[id] }))
                          }
                          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                          title={show ? t("rich.hide") : t("rich.show")}
                        >
                          {show ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => copyVal(id, item.value)}
                        className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                        title={t("rich.copyValue")}
                      >
                        {copiedId === id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

// ---------------- 7. Syntax-Highlighted Code Viewer with Line Numbers ----------------

const CodeHighlightViewer: React.FC<{ content: string; lang: string; label: string }> = ({
  content,
  lang,
  label,
}) => {
  const { t } = useI18n();
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);

  const lines = useMemo(() => {
    const highlighted = highlightCodeHtml(content, lang);
    return highlighted.split("\n");
  }, [content, lang]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="w-full h-full flex flex-col rounded-2xl bg-zinc-950 border border-zinc-800 overflow-hidden shadow-2xl">
      <div className="@container/tools px-4 py-2 border-b border-zinc-800 bg-zinc-900/70 flex items-center justify-between gap-2 shrink-0">
        <div className="text-xs text-zinc-400 flex min-w-0 items-center gap-2">
          <span title={label} className="truncate px-2 py-0.5 rounded bg-zinc-800 text-emerald-300 font-mono text-[11px]">
            {label}
          </span>
          <span className="shrink-0">{t("details.linesUnit", { count: lines.length })}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <button
            type="button"
            title={t("rich.wordWrap")}
            aria-label={t("rich.wordWrap")}
            aria-pressed={wrap}
            onClick={() => setWrap((w) => !w)}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs border transition cursor-pointer ${
              wrap
                ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <WrapText className="w-3.5 h-3.5" />
            <span className="hidden @min-[26rem]/tools:inline">{t("rich.wordWrap")}</span>
          </button>
          <button
            type="button"
            title={t("rich.copyCode")}
            aria-label={copied ? t("common.copied") : t("rich.copyCode")}
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span className="hidden @min-[26rem]/tools:inline">{copied ? t("common.copied") : t("rich.copyCode")}</span>
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-3 font-mono text-[13px] leading-6">
        <table className="w-full border-collapse">
          <tbody>
            {lines.map((lineHtml, idx) => (
              <tr key={idx} className="hover:bg-zinc-900/70">
                <td className="select-none text-right pr-4 pl-2 text-zinc-600 align-top w-12 text-xs">
                  {idx + 1}
                </td>
                <td
                  className={`hljs pr-4 ${
                    wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                  }`}
                  dangerouslySetInnerHTML={{ __html: lineHtml || " " }}
                />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

// ---------------- 8. Plain Text Comfortable Reading Mode ----------------

const PlainReadingViewer: React.FC<{ content: string; label: string }> = ({ content, label }) => {
  const { t } = useI18n();
  const [fontSize, setFontSize] = useState(16);
  const [copied, setCopied] = useState(false);

  const paragraphs = useMemo(() => content.split(/\r?\n/), [content]);
  const charCount = content.length;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="w-full h-full flex flex-col rounded-2xl bg-zinc-900/90 border border-zinc-800 overflow-hidden shadow-2xl">
      <div className="@container/tools px-4 py-2 border-b border-zinc-800 bg-zinc-950/60 flex items-center justify-between gap-2 shrink-0">
        <div className="text-xs text-zinc-400 min-w-0">
          {t("rich.readerHeader", {
            label,
            chars: charCount.toLocaleString(),
            lines: paragraphs.length,
          })}
        </div>
        <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
          <div className="flex items-center gap-1 bg-zinc-900 border border-zinc-800 rounded-lg px-1.5 py-0.5">
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.max(12, s - 2))}
              className="p-0.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
              title={t("rich.fontSmaller")}
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono text-zinc-300 w-9 text-center">
              {fontSize}px
            </span>
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.min(24, s + 2))}
              className="p-0.5 text-zinc-400 hover:text-zinc-100 cursor-pointer"
              title={t("rich.fontLarger")}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
          <button
            type="button"
            title={t("rich.copyFullText")}
            aria-label={copied ? t("common.copied") : t("rich.copyFullText")}
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span className="hidden @min-[26rem]/tools:inline">{copied ? t("common.copied") : t("rich.copyFullText")}</span>
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-6 py-8">
        <div
          className="max-w-3xl mx-auto text-zinc-200 leading-relaxed whitespace-pre-wrap break-words"
          style={{ fontSize: `${fontSize}px`, lineHeight: 1.85 }}
        >
          {content || <span className="text-zinc-500">{t("rich.emptyTextFile")}</span>}
        </div>
      </div>
    </div>
  );
};
