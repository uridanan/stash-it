/**
 * Text recovered from a page that ships its render source to the browser.
 *
 * remac.tech is an empty `<div id="root">` plus same-origin JSX files the
 * browser compiles with Babel. Running those scripts would execute whatever
 * a saved URL asked us to fetch. The copy is already in the source as
 * sentences, so it can be read as text. Minified bundles are left alone:
 * a `.js` file is not a source file, and scraping one produces garbage.
 */

/** Below this, the recovered strings are a slogan, not a page. */
export const MIN_RECOVERED_WORDS = 40;

const MAX_SOURCES = 8;

export type ClientSource =
  | { kind: "inline"; text: string }
  | { kind: "url"; url: URL };

const CODE_OR_STYLE =
  /\$\{|=>|\bfunction\b|https?:|\/\/|sans-serif|system-ui|blinkmac|apple-system|\bease\b|cubic-bezier|rgba?\(|#[0-9a-f]{3,8}\b|\b(?:px|rem|em|vh|vw)\b/i;

function looksLikeProse(raw: string): boolean {
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length < 12 || text.length > 600) return false;
  if (CODE_OR_STYLE.test(text)) return false;
  if (/[{};=<>]/.test(text)) return false;
  const words = text.split(" ").filter(Boolean);
  if (words.length < 3) return false;
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  if (letters / text.length < 0.55) return false;
  // A font stack is a comma list with no sentence. Prose that lists things
  // still ends a sentence.
  if ((text.match(/,/g) ?? []).length >= 3 && !/[.!?]/.test(text)) return false;
  if (words.length >= 8) return true;
  return /[.!?]/.test(text) && /^[A-Z0-9"']/.test(text);
}

function readLiteral(
  source: string,
  start: number,
): { value: string; end: number } | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      const next = source[i + 1] ?? "";
      value += next === "n" ? "\n" : next === "t" ? " " : next;
      i += 1;
      continue;
    }
    if (char === quote) return { value, end: i };
    if (quote !== "`" && (char === "\n" || char === "\r")) return null;
    value += char;
  }
  return null;
}

/** Sentences and headings, in source order, with code and CSS left out. */
export function proseFragments(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  const found: string[] = [];
  const seen = new Set<string>();
  const consider = (raw: string) => {
    const text = raw.replace(/\s+/g, " ").trim();
    if (!looksLikeProse(text)) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(text);
  };

  for (let i = 0; i < stripped.length; i++) {
    const char = stripped[i];
    if (char === '"' || char === "'" || char === "`") {
      const literal = readLiteral(stripped, i);
      if (!literal) {
        const lineEnd = stripped.indexOf("\n", i);
        i = lineEnd === -1 ? stripped.length : lineEnd;
        continue;
      }
      i = literal.end;
      if (literal.value.includes("${")) continue;
      consider(literal.value);
      continue;
    }
    if (char === ">") {
      const end = stripped.indexOf("<", i + 1);
      if (end === -1) break;
      const slice = stripped.slice(i + 1, end);
      // A tag's ">" can be followed by `{[...]` code before the next tag.
      // Consuming that span would skip the string literals inside it.
      if (/[{;`'"]/.test(slice)) continue;
      consider(slice);
      i = end - 1;
    }
  }
  return found;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * An article body built from render source, or null when the source did not
 * contain enough prose to be the page.
 */
export function articleFromClientSource(
  sources: readonly string[],
): { html: string; text: string } | null {
  const fragments: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const fragment of proseFragments(source)) {
      const key = fragment.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      fragments.push(fragment);
    }
  }
  const text = fragments.join(" ");
  const wordCount = text ? text.split(/\s+/).length : 0;
  if (wordCount < MIN_RECOVERED_WORDS) return null;
  return {
    html: fragments.map((fragment) => `<p>${escapeHtml(fragment)}</p>`).join(""),
    text,
  };
}

function isRenderSource(type: string, url: URL | null): boolean {
  if (type.includes("babel") || type.includes("jsx")) return true;
  return url !== null && url.pathname.toLowerCase().endsWith(".jsx");
}

/** Inline Babel/JSX blocks, then same-origin script URLs, in document order. */
export function clientSources(doc: Document, pageUrl: string): ClientSource[] {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return [];
  }
  const sources: ClientSource[] = [];
  for (const script of doc.querySelectorAll("script")) {
    if (sources.length >= MAX_SOURCES) break;
    const type = (script.getAttribute("type") ?? "").toLowerCase();
    const src = script.getAttribute("src");
    if (src) {
      let url: URL;
      try {
        url = new URL(src, page);
      } catch {
        continue;
      }
      if (url.origin !== page.origin) continue;
      if (!isRenderSource(type, url)) continue;
      sources.push({ kind: "url", url });
      continue;
    }
    if (!isRenderSource(type, null)) continue;
    const text = script.textContent ?? "";
    if (text.trim()) sources.push({ kind: "inline", text });
  }
  return sources;
}
