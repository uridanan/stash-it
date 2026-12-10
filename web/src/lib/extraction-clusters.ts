import { isTextArticleUrl } from "@/lib/source-url";

/**
 * How a site-wide extraction failure is noticed and retried.
 *
 * One dead link stays failed. Three articles from the same host, still
 * unexplained, are a wall: the daily pass refetches a few of them. After
 * three tries the row is left alone and shows up in the report a code change
 * can be written from. A new extractor revision sets the attempts back to
 * zero, so the same rows are tried again once the code might do better.
 */

/** Articles from one host before the daily pass treats it as a wall. */
export const CLUSTER_MIN = 3;

/** Automatic refetches per article. A manual refetch does not spend one. */
export const MAX_ATTEMPTS = 3;

/** Refetches of one host in a single run, so a large import cannot fan out. */
export const MAX_PER_HOST = 8;

/** Bumped when the extractor changes in a way that should retry old walls. */
export const EXTRACTOR_REVISION = "2026-12-03-collapsed";

export interface WatchedArticle {
  id: string;
  url: string;
  userId: string;
  content: string;
  wordCount: number;
  extractionFailed: boolean;
  extractionError: string | null;
  extractionAttempts: number;
}

export interface ExtractionCluster {
  host: string;
  error: string;
  count: number;
  sampleUrl: string;
  /** Every member has spent its retries. This is what a code fix is for. */
  exhausted: boolean;
}

/** Hostname without a leading www, or null when the value is not a page URL. */
export function articleHost(url: string): string | null {
  if (isTextArticleUrl(url)) return null;
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Rows the daily pass may still refetch.
 *
 * Historical failures have no stored reason, and are left alone: retrying
 * every dead link in an old import is how the bulk fetch job was taught not
 * to behave. A reason is recorded from the first failure after this shipped.
 */
export function isRetryCandidate(article: WatchedArticle): boolean {
  if (!article.extractionError) return false;
  if (article.extractionAttempts >= MAX_ATTEMPTS) return false;
  return articleHost(article.url) !== null;
}

/** Hosts with enough open failures to be worth a refetch. */
export function hostsToRetry(articles: readonly WatchedArticle[]): string[] {
  const counts = new Map<string, number>();
  for (const article of articles) {
    if (!isRetryCandidate(article)) continue;
    const host = articleHost(article.url);
    if (!host) continue;
    counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= CLUSTER_MIN)
    .map(([host]) => host)
    .sort();
}

export interface AttemptDecision {
  extractionFailed: boolean;
  extractionError: string | null;
  extractionAttempts: number;
  /** When false, the stored title and body stay as they are. */
  replaceContent: boolean;
}

/**
 * What to store after one automatic refetch.
 *
 * A wall or a network error never replaces a longer body that was already
 * saved. A thin body is accepted once the retries are used up, because it
 * may simply be a short article. A clean extract clears the failure.
 */
export function decideAttempt(
  article: WatchedArticle,
  outcome:
    | { ok: true; wordCount: number; error: string | null; failed: boolean }
    | { ok: false; error: string },
): AttemptDecision {
  const attempts = article.extractionAttempts + 1;

  if (!outcome.ok) {
    return {
      extractionFailed: article.content.length === 0 || article.extractionFailed,
      extractionError: outcome.error,
      extractionAttempts: attempts,
      replaceContent: false,
    };
  }

  if (!outcome.error) {
    return {
      extractionFailed: false,
      extractionError: null,
      extractionAttempts: 0,
      replaceContent: true,
    };
  }

  if (outcome.error === "thin-content" && attempts >= MAX_ATTEMPTS) {
    return {
      extractionFailed: false,
      extractionError: null,
      extractionAttempts: attempts,
      replaceContent: outcome.wordCount >= article.wordCount,
    };
  }

  const worseThanStored =
    article.content.length > 0 &&
    !article.extractionFailed &&
    article.wordCount > outcome.wordCount;
  return {
    extractionFailed: outcome.failed,
    extractionError: outcome.error,
    extractionAttempts: attempts,
    replaceContent: !worseThanStored,
  };
}

/**
 * Clusters whose retries are spent and whose reason is still a wall.
 *
 * Thin bodies are accepted at the last attempt, so they are not here. The
 * scheduled agent reads this list and does nothing when it is empty.
 */
export function unresolvedClusters(
  articles: readonly WatchedArticle[],
): ExtractionCluster[] {
  const groups = new Map<string, WatchedArticle[]>();
  for (const article of articles) {
    if (!article.extractionError) continue;
    if (article.extractionError === "thin-content") continue;
    if (article.extractionAttempts < MAX_ATTEMPTS) continue;
    const host = articleHost(article.url);
    if (!host) continue;
    const list = groups.get(host);
    if (list) list.push(article);
    else groups.set(host, [article]);
  }

  return [...groups.entries()]
    .filter(([, members]) => members.length >= CLUSTER_MIN)
    .map(([host, members]) => {
      const counts = new Map<string, number>();
      for (const member of members) {
        const code = member.extractionError ?? "";
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      const error =
        [...counts.entries()].sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
        )[0]?.[0] ?? "";
      return {
        host,
        error,
        count: members.length,
        sampleUrl: members[0].url,
        exhausted: true,
      };
    })
    .sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
}
