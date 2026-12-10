import { ExtractionError } from "@/lib/extract";

/**
 * A saved body that is not the article.
 *
 * "blocked-page" is a wall or a consent screen that parsed as a page.
 * "thin-content" is a real response whose text is only a dateline or a
 * fragment — the Israel Hayom failure, where Readability kept five words of
 * the header date. A genuine short piece can look the same, so a thin body
 * is retried and then accepted rather than marked unreadably failed.
 */
export type SuspectReason = "blocked-page" | "thin-content";

/** Below this, the body is a fragment. The date-line failure was five words. */
export const THIN_WORD_COUNT = 20;

const BLOCKED_PAGE_PHRASES = [
  "just a quick check",
  "enable javascript and cookies",
  "access denied",
  "you don't have permission to access",
  "you don’t have permission to access",
  "before you continue",
  "please verify you are a human",
  "cf-browser-verification",
];

export function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A wall or a fragment, or null when the body is worth keeping as the article. */
export function suspectReason(article: {
  title: string;
  content: string;
  wordCount: number;
}): SuspectReason | null {
  const haystack = `${article.title}\n${visibleText(article.content)}`.toLowerCase();
  if (BLOCKED_PAGE_PHRASES.some((phrase) => haystack.includes(phrase))) {
    return "blocked-page";
  }
  if (article.wordCount > 0 && article.wordCount < THIN_WORD_COUNT) {
    return "thin-content";
  }
  return null;
}

/** Stable code stored on the article. Walls and fragments use their own names. */
export function extractionErrorCode(err: unknown): string {
  if (err instanceof ExtractionError) return err.code;
  return "fetch-failed";
}

/**
 * Flags to store after a fetch.
 *
 * A blocked page is a failed extraction even when some HTML was saved, so the
 * reader says the page could not be read. A thin body stays readable: it may
 * be the whole article, and the retry pass is what checks that.
 */
export function extractionFlags(article: {
  title: string;
  content: string;
  wordCount: number;
}): { extractionFailed: boolean; extractionError: string | null } {
  const reason = suspectReason(article);
  if (reason === "blocked-page") {
    return { extractionFailed: true, extractionError: reason };
  }
  if (reason === "thin-content") {
    return { extractionFailed: false, extractionError: reason };
  }
  return { extractionFailed: false, extractionError: null };
}
