import hljs from "highlight.js/lib/core";
import { tGlobal } from "./i18n/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import dos from "highlight.js/lib/languages/dos";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import less from "highlight.js/lib/languages/less";
import lua from "highlight.js/lib/languages/lua";
import markdown from "highlight.js/lib/languages/markdown";
import nginx from "highlight.js/lib/languages/nginx";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import powershell from "highlight.js/lib/languages/powershell";
import properties from "highlight.js/lib/languages/properties";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

import type { FileEntry } from "./types";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("zsh", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("cs", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("patch", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("dos", dos);
hljs.registerLanguage("bat", dos);
hljs.registerLanguage("cmd", dos);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("toml", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("less", less);
hljs.registerLanguage("lua", lua);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("md", markdown);
hljs.registerLanguage("nginx", nginx);
hljs.registerLanguage("php", php);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("ps1", powershell);
hljs.registerLanguage("properties", properties);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("rs", rust);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);

export type TextViewKind =
  | "markdown"
  | "json"
  | "csv"
  | "html"
  | "log"
  | "kv"
  | "code"
  | "plain";

export interface TextFormatInfo {
  viewKind: TextViewKind;
  label: string;
  shortBadge: string;
  hljsLang: string;
  supportsSplit: boolean;
  delimiter?: "," | "\t";
}

function getExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const lower = base.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return "dockerfile";
  if (lower === "makefile" || lower === "gnumakefile") return "makefile";
  if (lower === "cmakelists.txt") return "cmake";
  if (lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".env")) return "env";
  if (
    lower === ".gitignore" ||
    lower === ".gitattributes" ||
    lower === ".gitmodules" ||
    lower === ".dockerignore" ||
    lower === ".npmignore" ||
    lower === ".eslintignore" ||
    lower === ".prettierignore" ||
    lower === ".editorconfig" ||
    lower === ".npmrc" ||
    lower === ".yarnrc"
  ) {
    return "conf";
  }
  if (lower === ".babelrc" || lower === ".eslintrc" || lower === ".prettierrc") {
    return "json";
  }
  if (lower === "cargo.lock") return "toml";
  if (lower === "license" || lower === "licence" || lower === "readme" || lower === "notice") {
    return "txt";
  }
  const idx = lower.lastIndexOf(".");
  return idx > 0 ? lower.slice(idx + 1) : "";
}

export function detectTextFormat(file: Pick<FileEntry, "name" | "mime_type">): TextFormatInfo {
  const ext = getExtension(file.name);
  const mime = file.mime_type.toLowerCase();

  if (ext === "md" || ext === "markdown" || ext === "mdx" || mime.includes("markdown")) {
    return {
      viewKind: "markdown",
      label: "Markdown",
      shortBadge: "MD",
      hljsLang: "markdown",
      supportsSplit: true,
    };
  }

  if (ext === "json" || ext === "jsonc" || mime === "application/json") {
    return {
      viewKind: "json",
      label: ext === "jsonc" ? "JSONC" : "JSON",
      shortBadge: "JSON",
      hljsLang: "json",
      supportsSplit: true,
    };
  }

  if (ext === "csv" || mime.includes("csv")) {
    return {
      viewKind: "csv",
      label: tGlobal("textFmt.csv"),
      shortBadge: "CSV",
      hljsLang: "plaintext",
      supportsSplit: true,
      delimiter: ",",
    };
  }

  if (ext === "tsv" || mime.includes("tab-separated")) {
    return {
      viewKind: "csv",
      label: tGlobal("textFmt.tsv"),
      shortBadge: "TSV",
      hljsLang: "plaintext",
      supportsSplit: true,
      delimiter: "\t",
    };
  }

  if (ext === "html" || ext === "htm" || mime === "text/html") {
    return {
      viewKind: "html",
      label: tGlobal("textFmt.html"),
      shortBadge: "HTML",
      hljsLang: "xml",
      supportsSplit: true,
    };
  }

  if (ext === "log") {
    return {
      viewKind: "log",
      label: tGlobal("textFmt.log"),
      shortBadge: "LOG",
      hljsLang: "plaintext",
      supportsSplit: false,
    };
  }

  if (ext === "ini" || ext === "env" || ext === "conf" || ext === "cfg" || ext === "properties") {
    const labelMap: Record<string, string> = {
      ini: tGlobal("textFmt.ini"),
      env: tGlobal("textFmt.env"),
      conf: tGlobal("textFmt.conf"),
      cfg: tGlobal("textFmt.cfg"),
      properties: tGlobal("textFmt.properties"),
    };
    return {
      viewKind: "kv",
      label: labelMap[ext] ?? tGlobal("textFmt.config"),
      shortBadge: ext.toUpperCase().slice(0, 4),
      hljsLang: ext === "properties" ? "properties" : "ini",
      supportsSplit: true,
    };
  }

  const codeMap: Record<string, { label: string; badge: string; lang: string }> = {
    rs: { label: "Rust", badge: "RS", lang: "rust" },
    py: { label: "Python", badge: "PY", lang: "python" },
    js: { label: "JavaScript", badge: "JS", lang: "javascript" },
    mjs: { label: "JavaScript", badge: "JS", lang: "javascript" },
    cjs: { label: "JavaScript", badge: "JS", lang: "javascript" },
    jsx: { label: "JSX", badge: "JSX", lang: "javascript" },
    ts: { label: "TypeScript", badge: "TS", lang: "typescript" },
    mts: { label: "TypeScript", badge: "TS", lang: "typescript" },
    cts: { label: "TypeScript", badge: "TS", lang: "typescript" },
    tsx: { label: "TSX", badge: "TSX", lang: "typescript" },
    vue: { label: "Vue", badge: "VUE", lang: "xml" },
    go: { label: "Go", badge: "GO", lang: "go" },
    java: { label: "Java", badge: "JAVA", lang: "java" },
    kt: { label: "Kotlin", badge: "KT", lang: "kotlin" },
    kts: { label: "Kotlin", badge: "KT", lang: "kotlin" },
    c: { label: "C", badge: "C", lang: "c" },
    h: { label: "C/C++ Header", badge: "H", lang: "cpp" },
    cpp: { label: "C++", badge: "C++", lang: "cpp" },
    cc: { label: "C++", badge: "C++", lang: "cpp" },
    hpp: { label: "C++ Header", badge: "HPP", lang: "cpp" },
    cs: { label: "C#", badge: "C#", lang: "csharp" },
    php: { label: "PHP", badge: "PHP", lang: "php" },
    rb: { label: "Ruby", badge: "RB", lang: "ruby" },
    swift: { label: "Swift", badge: "SWFT", lang: "swift" },
    lua: { label: "Lua", badge: "LUA", lang: "lua" },
    sql: { label: "SQL", badge: "SQL", lang: "sql" },
    sh: { label: "Shell", badge: "SH", lang: "bash" },
    bash: { label: "Bash", badge: "SH", lang: "bash" },
    zsh: { label: "Zsh", badge: "ZSH", lang: "bash" },
    ps1: { label: "PowerShell", badge: "PS1", lang: "powershell" },
    bat: { label: "Batch", badge: "BAT", lang: "dos" },
    cmd: { label: "CMD", badge: "CMD", lang: "dos" },
    css: { label: "CSS", badge: "CSS", lang: "css" },
    scss: { label: "SCSS", badge: "SCSS", lang: "scss" },
    less: { label: "Less", badge: "LESS", lang: "less" },
    xml: { label: "XML", badge: "XML", lang: "xml" },
    yaml: { label: "YAML", badge: "YAML", lang: "yaml" },
    yml: { label: "YAML", badge: "YML", lang: "yaml" },
    toml: { label: "TOML", badge: "TOML", lang: "ini" },
    diff: { label: "Diff", badge: "DIFF", lang: "diff" },
    patch: { label: "Patch", badge: "DIFF", lang: "diff" },
    dockerfile: { label: "Dockerfile", badge: "DKR", lang: "dockerfile" },
    makefile: { label: "Makefile", badge: "MAKE", lang: "bash" },
    cmake: { label: "CMake", badge: "CMK", lang: "bash" },
  };

  if (ext in codeMap) {
    const info = codeMap[ext];
    return {
      viewKind: "code",
      label: info.label,
      shortBadge: info.badge,
      hljsLang: info.lang,
      supportsSplit: false,
    };
  }

  return {
    viewKind: "plain",
    label: ext ? tGlobal("textFmt.extText", { ext: ext.toUpperCase() }) : tGlobal("textFmt.plainText"),
    shortBadge: ext ? ext.toUpperCase().slice(0, 4) : "TXT",
    hljsLang: "plaintext",
    supportsSplit: false,
  };
}

export function highlightCodeHtml(code: string, lang?: string): string {
  try {
    if (lang && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
    return hljs.highlightAuto(code).value;
  } catch {
    return code
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }
}
