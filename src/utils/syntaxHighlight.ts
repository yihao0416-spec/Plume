export type TokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "type"
  | "property"
  | "punctuation";

export interface SyntaxToken {
  text: string;
  kind: TokenKind;
}

const KEYWORDS_BY_LANG: Record<string, Set<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
    "false", "finally", "for", "from", "function", "if", "implements", "import",
    "in", "instanceof", "interface", "let", "new", "null", "of", "package",
    "private", "protected", "public", "readonly", "return", "static", "super",
    "switch", "this", "throw", "true", "try", "type", "typeof", "undefined",
    "var", "void", "while", "with", "yield", "as", "is", "keyof",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn",
    "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let",
    "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self",
    "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while", "Some", "None", "Ok", "Err",
  ]),
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "False", "finally", "for", "from",
    "global", "if", "import", "in", "is", "lambda", "None", "nonlocal", "not",
    "or", "pass", "raise", "return", "True", "try", "while", "with", "yield",
  ]),
  cstyle: new Set([
    "auto", "bool", "break", "case", "catch", "char", "class", "const",
    "continue", "default", "delete", "do", "double", "else", "enum", "explicit",
    "extern", "false", "float", "for", "func", "go", "goto", "if", "import",
    "inline", "int", "interface", "internal", "long", "namespace", "new", "nil",
    "null", "override", "package", "private", "protected", "public", "range",
    "readonly", "return", "short", "signed", "sizeof", "static", "string",
    "struct", "switch", "template", "this", "throw", "true", "try", "typedef",
    "typename", "uint", "unsigned", "using", "var", "virtual", "void", "while",
  ]),
  shell: new Set([
    "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "case",
    "esac", "function", "return", "export", "local", "echo", "exit", "set",
    "param", "foreach", "switch", "try", "catch", "finally",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON",
    "GROUP", "BY", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "INSERT", "INTO",
    "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "DROP",
    "ALTER", "AS", "AND", "OR", "NOT", "NULL", "IS", "IN", "EXISTS", "DISTINCT",
    "select", "from", "where", "join", "left", "right", "inner", "on", "group",
    "by", "order", "asc", "desc", "limit", "insert", "into", "values", "update",
    "set", "delete", "create", "table", "as", "and", "or", "not", "null", "is",
  ]),
};

export function detectLanguage(ext: string): string {
  const e = ext.toLowerCase().replace(/^\./, "");
  if (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(e)) return "js";
  if (e === "rs") return "rust";
  if (e === "py") return "python";
  if (["json", "jsonc", "jsonl"].includes(e)) return "json";
  if (["yaml", "yml", "toml", "ini", "conf", "env"].includes(e)) return "config";
  if (["html", "htm", "xml", "svg", "vue", "svelte"].includes(e)) return "markup";
  if (["css", "scss", "less"].includes(e)) return "css";
  if (["sh", "bash", "zsh", "ps1", "bat", "cmd"].includes(e)) return "shell";
  if (e === "sql") return "sql";
  if (["c", "h", "cpp", "cc", "cxx", "hpp", "cs", "java", "kt", "go", "swift", "dart"].includes(e)) {
    return "cstyle";
  }
  return "plain";
}

export function tokenizeLine(line: string, lang: string): SyntaxToken[] {
  if (!line || lang === "plain") {
    return [{ text: line, kind: "plain" }];
  }

  const tokens: SyntaxToken[] = [];
  let i = 0;
  const len = line.length;
  const kwSet = KEYWORDS_BY_LANG[lang];

  const push = (text: string, kind: TokenKind) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ text, kind });
    }
  };

  while (i < len) {
    const ch = line[i];

    // Comments
    if (
      (lang === "js" || lang === "rust" || lang === "cstyle" || lang === "css" || lang === "json") &&
      ch === "/" &&
      line[i + 1] === "/"
    ) {
      push(line.slice(i), "comment");
      break;
    }
    if (
      (lang === "python" || lang === "shell" || lang === "config") &&
      ch === "#"
    ) {
      push(line.slice(i), "comment");
      break;
    }
    if (lang === "sql" && ch === "-" && line[i + 1] === "-") {
      push(line.slice(i), "comment");
      break;
    }

    // Markup tags
    if (lang === "markup" && ch === "<") {
      const end = line.indexOf(">", i);
      if (end !== -1) {
        push(line.slice(i, end + 1), "keyword");
        i = end + 1;
        continue;
      }
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (line[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const str = line.slice(i, j);
      // JSON key detection
      if (lang === "json") {
        let k = j;
        while (k < len && (line[k] === " " || line[k] === "\t")) k++;
        push(str, line[k] === ":" ? "property" : "string");
      } else {
        push(str, "string");
      }
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < len && /[0-9a-fA-FxXoObB_.]/.test(line[j])) j++;
      push(line.slice(i, j), "number");
      i = j;
      continue;
    }

    // Identifiers / keywords / config keys
    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_$-]/.test(line[j])) j++;
      const word = line.slice(i, j);

      if (lang === "config") {
        let k = j;
        while (k < len && line[k] === " ") k++;
        if (line[k] === ":" || line[k] === "=") {
          push(word, "property");
        } else if (word === "true" || word === "false" || word === "null") {
          push(word, "keyword");
        } else {
          push(word, "plain");
        }
      } else if (lang === "json") {
        if (word === "true" || word === "false" || word === "null") {
          push(word, "keyword");
        } else {
          push(word, "plain");
        }
      } else if (kwSet?.has(word)) {
        push(word, "keyword");
      } else if (/^[A-Z][a-zA-Z0-9_]*$/.test(word) && word.length > 1) {
        push(word, "type");
      } else {
        push(word, "plain");
      }
      i = j;
      continue;
    }

    push(ch, "plain");
    i++;
  }

  return tokens;
}

export function tokenClassName(kind: TokenKind): string {
  switch (kind) {
    case "keyword":
      return "text-sky-500 dark:text-sky-400 font-medium";
    case "string":
      return "text-emerald-600 dark:text-emerald-400";
    case "number":
      return "text-amber-600 dark:text-amber-300";
    case "comment":
      return "text-slate-400 dark:text-slate-500 italic";
    case "type":
      return "text-violet-600 dark:text-violet-300";
    case "property":
      return "text-cyan-700 dark:text-cyan-300";
    default:
      return "";
  }
}
