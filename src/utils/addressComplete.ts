import { isThisPcPath, THIS_PC_PATH as THIS_PC_PATH_FOR_COMPLETE } from "./path";

export interface AddressSuggestion {
  name: string;
  path: string;
}

function replaceSlashes(s: string): string {
  return s.replace(/\//g, "\\");
}

function isAbsoluteWinPath(p: string): boolean {
  return /^[a-zA-Z]:\\/.test(p) || p.startsWith("\\\\");
}

/**
 * Returns true ONLY when the user's CURRENT input text itself contains a `~` home
 * prefix or a syntactically valid `%VAR%` placeholder (`%ProgramFiles(x86)%` etc.).
 * Literal `%` in `baseDir` or a `50% Photos` folder never triggers expansion here.
 */
export function inputHasEnvOrHome(input: string): boolean {
  const s = input.trim();
  if (!s) return false;
  if (/^~([\\/]|$)/.test(s)) return true;
  return /%[A-Za-z_][A-Za-z0-9_()\-]*%/.test(s);
}


/**
 * If `raw` starts with the literal directory `baseDir` (case-insensitive, separator-agnostic),
 * returns the remainder AFTER `baseDir` ("" when equal), else `null`.
 */
function stripLiteralBasePrefix(raw: string, baseDir?: string): string | null {
  if (!baseDir || isThisPcPath(baseDir)) return null;
  const b = replaceSlashes(baseDir.trim()).replace(/\\+$/, "");
  const r = replaceSlashes(raw);
  if (!b || !r) return null;
  const bl = b.toLowerCase();
  const rl = r.toLowerCase();
  if (rl === bl) return "";
  if (rl.startsWith(bl + "\\")) return r.slice(b.length + 1);
  return null;
}

/**
 * Pure lexical normalization of a Windows path resolving `.` and `..` segments.
 * Never touches `%VAR%` or expands `~`, and never climbs above drive/UNC root.
 */
export function normalizePathLexical(input: string): string {
  let p = replaceSlashes(input.trim());
  if (!p) return "";

  const isUnc = p.startsWith("\\\\");
  const parts: string[] = [];
  let prefix = "";

  if (isUnc) {
    // Extract \\server\share as immutable root prefix so `..` never climbs above share root.
    const uncRest = p.replace(/^\\+/, "");
    const segs = uncRest.split("\\").filter(Boolean);
    if (segs.length >= 1) {
      prefix = "\\\\" + segs[0];
      if (segs.length >= 2) {
        prefix += "\\" + segs[1];
        p = segs.slice(2).join("\\");
      } else {
        p = "";
      }
      prefix += "\\";
    } else {
      return "\\\\";
    }
  } else if (/^[a-zA-Z]:/.test(p)) {
    prefix = p.slice(0, 2) + "\\";
    p = p.slice(2).replace(/^\\+/, "");
  } else if (p.startsWith("\\")) {
    prefix = "\\";
    p = p.replace(/^\\+/, "");
  }

  for (const seg of p.split("\\")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!prefix) {
        // Relative path without known root keeps leading `..`.
        parts.push("..");
      }
      // With an absolute root prefix (`C:\`, `\\server\share\`, `\`), extra `..` is ignored.
      continue;
    }
    parts.push(seg);
  }

  const out = prefix + parts.join("\\");
  if (out.length > 3 && out.endsWith("\\") && !out.startsWith("\\\\")) {
    return out.slice(0, -1);
  }
  return out;
}

/**
 * Resolves a possibly-relative parent fragment (`..`, `sub\..`, etc.) against `baseDir`.
 */
export function resolveParentDir(parentRaw: string, baseDir?: string): string {
  const raw = replaceSlashes(parentRaw).trim();
  if (!raw) return baseDir ? normalizePathLexical(baseDir) : "";
  if (isAbsoluteWinPath(raw) || raw.startsWith("\\")) {
    return normalizePathLexical(raw);
  }
  if (inputHasEnvOrHome(raw)) {
    // Env / home shorthand cannot be lexically resolved without backend expansion;
    // return as-is and let prefix checks work on name alone.
    return raw;
  }
  if (baseDir && isAbsoluteWinPath(replaceSlashes(baseDir))) {
    const joined = baseDir.replace(/\\+$/, "") + "\\" + raw;
    return normalizePathLexical(joined);
  }
  return normalizePathLexical(raw);
}

/**
 * Returns whether `s` is a valid autocomplete candidate for the CURRENT `draft`.
 * Handles `.` / `..` lexical segments, relative parent paths (resolved against
 * optional `baseDir`), drive-letter shorthand and env/home prefixes.
 */
export function isSuggestionValidForDraft(
  s: AddressSuggestion,
  draft: string,
  baseDir?: string
): boolean {
  if (!s || typeof s.name !== "string" || typeof s.path !== "string") {
    return false;
  }
  const raw = draft.replace(/\s+$/, "");
  if (!raw || isThisPcPath(raw)) return false;

  // Drive-letter shorthand mode (e.g. "c" or "C:" -> "C:\") only when no separators.
  if (!raw.includes("\\") && !raw.includes("/")) {
    const isDriveShorthand = /^[a-zA-Z]:?$/.test(raw);
    if (isDriveShorthand) {
      const normPath = s.path.replace(/\//g, "\\").toLowerCase();
      return normPath.startsWith(raw.toLowerCase());
    }
    if (!baseDir) {
      // No baseDir context: validate prefix only (legacy 2-arg behaviour for plain name).
      return s.name.toLowerCase().startsWith(raw.toLowerCase());
    }
    return s.name.toLowerCase().startsWith(raw.toLowerCase());
  }

  const lastSep = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
  const prefix = raw.slice(lastSep + 1).toLowerCase();
  if (!s.name.toLowerCase().startsWith(prefix)) return false;

  const parentRaw = raw.slice(0, lastSep);
  const sNorm = s.path.replace(/\//g, "\\");
  const sLower = sNorm.toLowerCase();
  const nameLower = s.name.toLowerCase();
  // Strip trailing separator from candidate path before locating name segment.
  const sTrim = sNorm.replace(/\\+$/, "");
  const sTrimLower = sTrim.toLowerCase();
  let sDir = "";
  if (sTrimLower.endsWith(nameLower)) {
    sDir = sTrim.slice(0, sTrim.length - nameLower.length).replace(/\\+$/, "");
  } else {
    const idx = sLower.lastIndexOf("\\" + nameLower);
    if (idx >= 0) sDir = sNorm.slice(0, idx);
  }

  if (!sDir) return true;

  // Skip strict parent comparison when input uses env vars or ~ shorthand.
  const remAfterBase = stripLiteralBasePrefix(parentRaw, baseDir);
  const parentPartForEnv = remAfterBase !== null ? remAfterBase : parentRaw;
  if (inputHasEnvOrHome(parentPartForEnv)) return true;

  if (isAbsoluteWinPath(replaceSlashes(parentRaw)) || parentRaw.startsWith("\\")) {
    return normalizePathLexical(sDir).toLowerCase() ===
      normalizePathLexical(parentRaw).toLowerCase();
  }

  // Relative parent (e.g. ".." or "sub\.."): resolve against baseDir if known.
  if (baseDir && isAbsoluteWinPath(replaceSlashes(baseDir))) {
    const resolvedParent = resolveParentDir(parentRaw, baseDir);
    const normS = normalizePathLexical(sDir).toLowerCase().replace(/\\+$/, "") || "\\";
    const normP = normalizePathLexical(resolvedParent).toLowerCase().replace(/\\+$/, "") || "\\";
    return normS === normP;
  }

  return true;
}

export function filterSuggestionsForDraft<T extends AddressSuggestion>(
  items: readonly T[],
  draft: string,
  baseDir?: string
): T[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.filter((s) => isSuggestionValidForDraft(s, draft, baseDir));
}

/**
 * Splits user input into a backend directory query and leaf prefix.
 * `parentQuery` is what we send to `list_directory` (with expandEnv=true).
 */
export interface AddressListRequest {
  path: string;
  expandEnv: boolean;
  basePath?: string;
}

export function buildAutocompleteQuery(
  draft: string,
  baseDir?: string
): {
  parentQuery: string;
  prefix: string;
  isDriveShorthand: boolean;
  request: AddressListRequest;
} | null {
  const raw = draft.replace(/\s+$/, "");
  if (!raw || isThisPcPath(raw)) return null;

  if (!raw.includes("\\") && !raw.includes("/") && /^[a-zA-Z]:?$/.test(raw)) {
    const normDrive = raw.endsWith(":") ? `${raw}\\` : raw;
    return {
      parentQuery: normDrive,
      prefix: "",
      isDriveShorthand: true,
      request: buildAddressListRequest(normDrive, baseDir),
    };
  }

  const lastSep = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
  const parentRaw = lastSep >= 0 ? raw.slice(0, lastSep + 1) : "";
  const prefix = lastSep >= 0 ? raw.slice(lastSep + 1) : raw;

  let parentQuery = parentRaw;
  if (parentRaw) {
    if (parentRaw.startsWith("\\\\")) {
      // UNC validation: require \\server\share\ before querying
      const parts = parentRaw.slice(2).split("\\").filter(Boolean);
      if (parts.length < 2) return null;
    }
    // Relative paths like "..\\" or "50% Photos\\" resolve against literal baseDir
    // when THIS parent fragment has no env/home placeholder of its own.
    if (
      baseDir &&
      isAbsoluteWinPath(replaceSlashes(baseDir)) &&
      !inputHasEnvOrHome(parentRaw)
    ) {
      parentQuery = resolveParentDir(parentRaw, baseDir);
    }
  } else if (baseDir && isAbsoluteWinPath(replaceSlashes(baseDir))) {
    parentQuery = baseDir;
  }

  // Shared request rule: delegate to the exact same buildAddressListRequest used by navigation.
  // Pass `parentRaw` (NOT parentQuery which may already have literal baseDir concatenated) whenever parentRaw exists.
  const request: AddressListRequest = parentRaw
    ? buildAddressListRequest(parentRaw, baseDir)
    : buildAddressListRequest(".", baseDir);

  return { parentQuery, prefix, isDriveShorthand: false, request };
}


export type AddressTabDecision =
  | { kind: "complete"; nextDraft: string; suggestion: AddressSuggestion }
  | { kind: "noop" };

/**
 * Tab is EXCLUSIVELY a text-completion key in the address bar: it NEVER navigates
 * and NEVER commits a directory path (even a complete one). Navigation is Enter-only.
 * When matching candidates exist, returns the candidate path text to place into the input.
 */
export function resolveAddressTab(
  draft: string,
  items: readonly AddressSuggestion[],
  baseDir?: string
): AddressTabDecision {
  const raw = draft.replace(/\s+$/, "");
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "noop" };

  const base = baseDir && !isThisPcPath(baseDir) ? baseDir : undefined;
  const valid = filterSuggestionsForDraft(items, raw, base);
  const lastSep = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
  const leaf = raw.slice(lastSep + 1).toLowerCase();

  if (valid.length > 0) {
    const chosen =
      valid.find((s) => s.name.toLowerCase() === leaf) ?? valid[0];
    const nextDraft = chosen.path.endsWith("\\") ? chosen.path : `${chosen.path}\\`;
    return { kind: "complete", nextDraft, suggestion: chosen };
  }
  return { kind: "noop" };
}

/**
 * Resolves user-typed address bar input against the CURRENT tab directory for relative paths
 * (`.`, `..`, `..\foo`, `sub\dir`, etc.), never against the process working directory.
 * Paths starting with `~` or containing `%VAR%` are left for backend expansion (backend expands
 * them to absolute paths.
 */
function isEnvPlaceholderSegment(seg: string): boolean {
  if (seg === "~") return true;
  return /^%[A-Za-z_][A-Za-z0-9_()\-]*%$/.test(seg);
}

/**
 * Lexical normalizer that NEVER pops an unexpanded `%VAR%` or `~` segment on `..`
 * (e.g. `C:\base\%TEMP%\..` keeps `..` until AFTER `%TEMP%` is expanded on the backend).
 */
function normalizeInputPreservingEnvParents(input: string): string {
  let p = replaceSlashes(input.trim());
  if (!p) return "";

  const isUnc = p.startsWith("\\\\");
  const parts: string[] = [];
  let prefix = "";

  if (isUnc) {
    const uncRest = p.replace(/^\\+/, "");
    const segs = uncRest.split("\\").filter(Boolean);
    if (segs.length >= 1) {
      prefix = "\\\\" + segs[0];
      if (segs.length >= 2) {
        prefix += "\\" + segs[1];
        p = segs.slice(2).join("\\");
      } else {
        p = "";
      }
      prefix += "\\";
    } else {
      return "\\\\";
    }
  } else if (/^[a-zA-Z]:/.test(p)) {
    prefix = p.slice(0, 2) + "\\";
    p = p.slice(2).replace(/^\\+/, "");
  } else if (p.startsWith("\\")) {
    prefix = "\\";
    p = p.replace(/^\\+/, "");
  }

  for (const seg of p.split("\\")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      const last = parts[parts.length - 1];
      if (last && last !== ".." && !isEnvPlaceholderSegment(last)) {
        parts.pop();
      } else if (last === ".." || (last && isEnvPlaceholderSegment(last))) {
        parts.push("..");
      } else if (!prefix) {
        parts.push("..");
      }
      continue;
    }
    parts.push(seg);
  }

  const out = prefix + parts.join("\\");
  if (out.length > 3 && out.endsWith("\\") && !out.startsWith("\\\\")) {
    return out.slice(0, -1);
  }
  return out;
}

/**
 * Resolves user-typed address bar input against the CURRENT tab directory for relative paths.
 * Critical ordering invariant:
 *  - Input rooted at `%VAR%` (including `%ProgramFiles(x86)%`) or `~` is NOT relative to `baseDir`
 *    and never has `..` collapsed across that placeholder before expansion.
 *  - Backend `list_directory` (`expandEnv: true`) expands `%VAR%` / `~` FIRST and only THEN resolves `..`,
 *    using `basePath` solely if the expanded result is still relative.
 *  - Literal `%` folder names (e.g. `50% Photos`) are joined to `baseDir` as ordinary literal segments.
 */
export function resolveAddressInputPath(typed: string, baseDir?: string): string {
  const raw = typed.trim();
  if (!raw) return "";
  if (isThisPcPath(raw)) return THIS_PC_PATH_FOR_COMPLETE;
  const s = replaceSlashes(raw);

  if (s === "~" || s.startsWith("~\\")) return s;

  // Rooted at an environment variable segment (`%USERPROFILE%\..`, `%ProgramFiles(x86)%`, etc.):
  // keep verbatim structure so backend expands the variable FIRST and resolves `..` afterwards.
  const firstSeg = s.replace(/^\\+/, "").split("\\")[0] ?? "";
  if (/^%[A-Za-z_][A-Za-z0-9_()\-]*%$/.test(firstSeg)) {
    return normalizeInputPreservingEnvParents(s);
  }

  if (/^[a-zA-Z]:\\/.test(s) || s.startsWith("\\\\")) {
    return normalizeInputPreservingEnvParents(s);
  }
  if (s.startsWith("\\")) {
    if (baseDir && /^[a-zA-Z]:/.test(baseDir) && !isThisPcPath(baseDir)) {
      return normalizeInputPreservingEnvParents(baseDir.slice(0, 2) + s);
    }
    return normalizeInputPreservingEnvParents(s);
  }
  const driveRel = s.match(/^([a-zA-Z]):(.*)$/);
  if (driveRel) {
    if (baseDir && !isThisPcPath(baseDir) && baseDir.slice(0, 2).toLowerCase() === driveRel[1].toLowerCase() + ":") {
      const rest = driveRel[2].replace(/^\\+/, "");
      const joined = rest ? `${baseDir.replace(/\\+$/, "")}\\${rest}` : baseDir;
      return normalizeInputPreservingEnvParents(joined);
    }
    const rest = driveRel[2].replace(/^\\+/, "");
    return normalizeInputPreservingEnvParents(`${driveRel[1]}:\\${rest}`);
  }

  if (baseDir && !isThisPcPath(baseDir)) {
    const joined = `${baseDir.replace(/\\+$/, "")}\\${s}`;
    return normalizeInputPreservingEnvParents(joined);
  }
  return normalizeInputPreservingEnvParents(s);
}

/**
 * SINGLE shared request builder for address-bar navigation AND autocomplete.
 * Invariants:
 *  - `baseDir` (current tab directory) is ALWAYS treated as a LITERAL path: a `%` in `baseDir`
 *    (e.g. a folder literally named `%TEMP%` or `%VAR%`) is never expanded by us or by the backend.
 *  - Variable (`%VAR%`) and `~` expansion happens ONLY when `rawInput` itself contains a valid
 *    env placeholder or `~` prefix (`inputHasEnvOrHome(rawInput)`).
 *  - When `expandEnv` is true we pass the raw `rawInput` (NOT pre-joined with `baseDir`) plus
 *    `basePath = literalBase` to the backend, which expands `rawInput` FIRST, resolves `..` AFTER
 *    expansion, and joins the literal `basePath` only if the expanded result is still relative.
 *  - When `expandEnv` is false we resolve `rawInput` lexically against literal `baseDir` right here
 *    into an absolute literal path, so the backend never touches `%` nor the process CWD.
 */
export function buildAddressListRequest(
  rawInput: string,
  baseDir?: string
): AddressListRequest {
  const literalBase =
    baseDir && !isThisPcPath(baseDir)
      ? (() => {
          const norm = replaceSlashes(baseDir.trim());
          const stripped = norm.replace(/\\+$/, "");
          return stripped.length >= 2 ? stripped : norm;
        })()
      : undefined;
  const raw = rawInput.trim();
  if (isThisPcPath(raw)) {
    return { path: THIS_PC_PATH_FOR_COMPLETE, expandEnv: false };
  }
  if (!raw) {
    return {
      path: literalBase || "",
      expandEnv: false,
      ...(literalBase ? { basePath: literalBase } : {}),
    };
  }

  const restAfterLiteralBase = stripLiteralBasePrefix(raw, literalBase);
  const inputPartForEnv =
    restAfterLiteralBase !== null ? restAfterLiteralBase : replaceSlashes(raw);
  const needsEnvExpansion =
    inputPartForEnv.length > 0 && inputHasEnvOrHome(inputPartForEnv);

  if (needsEnvExpansion) {
    // Expand ONLY the newly typed fragment (`inputPartForEnv`), NEVER the literal base directory.
    return {
      path: replaceSlashes(inputPartForEnv),
      expandEnv: true,
      ...(literalBase ? { basePath: literalBase } : {}),
    };
  }

  // Pure literal input (may contain literal `%` such as `50% Photos` or literal `%VAR%` in baseDir):
  // never expand env; resolve lexically to an absolute literal path.
  return {
    path: resolveLiteralAddressInputPath(raw, literalBase),
    expandEnv: false,
    ...(literalBase ? { basePath: literalBase } : {}),
  };
}

/**
 * Pure literal path resolution (NO env expansion anywhere, `%` segments are ordinary folder names):
 * `.` and `..` resolve lexically against literal `baseDir` (so a folder literally named `%TEMP%`
 * is popped normally by `..`).
 */
export function resolveLiteralAddressInputPath(typed: string, baseDir?: string): string {
  const raw = typed.trim();
  if (!raw) return "";
  if (isThisPcPath(raw)) return THIS_PC_PATH_FOR_COMPLETE;
  const s = replaceSlashes(raw);
  if (/^[a-zA-Z]:\\/.test(s) || s.startsWith("\\\\")) {
    return normalizePathLexical(s);
  }
  if (s.startsWith("\\")) {
    if (baseDir && /^[a-zA-Z]:/.test(baseDir) && !isThisPcPath(baseDir)) {
      return normalizePathLexical(baseDir.slice(0, 2) + s);
    }
    return normalizePathLexical(s);
  }
  const driveRel = s.match(/^([a-zA-Z]):(.*)$/);
  if (driveRel) {
    if (baseDir && !isThisPcPath(baseDir) && baseDir.slice(0, 2).toLowerCase() === driveRel[1].toLowerCase() + ":") {
      const rest = driveRel[2].replace(/^\\+/, "");
      const joined = rest ? `${baseDir.replace(/\\+$/, "")}\\${rest}` : baseDir;
      return normalizePathLexical(joined);
    }
    const rest = driveRel[2].replace(/^\\+/, "");
    return normalizePathLexical(`${driveRel[1]}:\\${rest}`);
  }
  if (baseDir && !isThisPcPath(baseDir)) {
    return normalizePathLexical(`${baseDir.replace(/\\+$/, "")}\\${s}`);
  }
  return normalizePathLexical(s);
}
