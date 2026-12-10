import { prisma } from "@/lib/db";
import {
  DEFAULT_ORDER,
  DEFAULT_SORT,
  type ArticleSort,
  type SortOrder,
} from "@/lib/sort";
import { autoTagsFor } from "@/lib/auto-tags";
import { articleHost } from "@/lib/extraction-clusters";
import { extractionErrorCode, extractionFlags } from "@/lib/extraction-quality";
import { ExtractionError, extractArticle } from "@/lib/extract";
import { sourceUrl, urlAfterRedirect } from "@/lib/source-url";
import { prepareTextArticle } from "@/lib/text-article";
import { applyAutoTags, attachNamedCollections } from "@/lib/tags";
import { runAiTasksOnSave } from "@/lib/ai-tasks";
export {
  DEFAULT_ORDER,
  DEFAULT_SORT,
  parseOrder,
  parseSort,
  type ArticleSort,
  type SortOrder,
} from "@/lib/sort";

import type {
  ArticleDTO,
  ArticleListItemDTO,
  ArticleState,
} from "@/types";

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;

/**
 * Parse an article state from API input. Accepts "unread"/"archived"
 * (the documented contract) as well as "UNREAD"/"ARCHIVED".
 */
export function parseArticleState(value: unknown): ArticleState | null {
  if (typeof value !== "string") return null;
  const normalized = value.toUpperCase();
  return normalized === "UNREAD" || normalized === "ARCHIVED"
    ? normalized
    : null;
}

/**
 * Structural shape of an Article row as returned by the query helpers
 * (list queries omit `content`). Dates are Date objects; API routes
 * serialize them to ISO strings via the DTO helpers below.
 */
export interface ArticleListRow {
  id: string;
  url: string;
  title: string;
  siteName: string | null;
  author: string | null;
  excerpt: string | null;
  wordCount: number;
  readingMinutes: number;
  leadImageUrl: string | null;
  state: ArticleState;
  starred: boolean;
  extractionFailed: boolean;
  savedAt: Date;
  readAt: Date | null;
  publishedAt: Date | null;
  lang: string | null;
}

export interface ArticleRow extends ArticleListRow {
  content: string;
  summary: string | null;
}

const LIST_SELECT = {
  id: true,
  url: true,
  title: true,
  siteName: true,
  author: true,
  excerpt: true,
  wordCount: true,
  readingMinutes: true,
  leadImageUrl: true,
  state: true,
  starred: true,
  extractionFailed: true,
  savedAt: true,
  readAt: true,
  publishedAt: true,
  lang: true,
} as const;

export function toArticleListItemDTO(row: ArticleListRow): ArticleListItemDTO {
  return {
    id: row.id,
    // Text articles store a non-link identity in `url`. Callers see null.
    url: sourceUrl(row.url),
    title: row.title,
    siteName: row.siteName,
    author: row.author,
    excerpt: row.excerpt,
    wordCount: row.wordCount,
    readingMinutes: row.readingMinutes,
    leadImageUrl: row.leadImageUrl,
    state: row.state,
    starred: row.starred,
    extractionFailed: row.extractionFailed,
    savedAt: row.savedAt.toISOString(),
    readAt: row.readAt ? row.readAt.toISOString() : null,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    lang: row.lang,
  };
}

export function toArticleDTO(row: ArticleRow): ArticleDTO {
  return { ...toArticleListItemDTO(row), content: row.content, summary: row.summary };
}

export interface ListArticlesParams {
  userId: string;
  state?: ArticleState;
  starred?: boolean;
  q?: string;
  /** Restrict to articles carrying this tag id. */
  tagId?: string;
  sort?: ArticleSort;
  order?: SortOrder;
  cursor?: string;
  limit?: number;
}

export interface ListArticlesResult {
  articles: ArticleListRow[];
  nextCursor: string | null;
}

/** Sidebar totals. Home is the unread list; Read is the archive; Starred spans both. */
export interface LibraryCounts {
  unread: number;
  read: number;
  starred: number;
}

export async function libraryCounts(userId: string): Promise<LibraryCounts> {
  const [unread, read, starred] = await Promise.all([
    prisma.article.count({ where: { userId, state: "UNREAD" } }),
    prisma.article.count({ where: { userId, state: "ARCHIVED" } }),
    prisma.article.count({ where: { userId, starred: true } }),
  ]);
  return { unread, read, starred };
}

/** Shared by the paged list and the id list, so a queue cannot drift from the screen. */
function listFilter({
  userId,
  state,
  starred,
  q,
  tagId,
}: Omit<ListArticlesParams, "sort" | "order" | "cursor" | "limit">) {
  return {
    userId,
    ...(state !== undefined ? { state } : {}),
    ...(starred !== undefined ? { starred } : {}),
    ...(tagId !== undefined ? { tags: { some: { tagId } } } : {}),
    ...(q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" as const } },
            { excerpt: { contains: q, mode: "insensitive" as const } },
            { siteName: { contains: q, mode: "insensitive" as const } },
            // Full text and tags too, so "that piece about ospreys" is
            // findable when the word never made it into the title.
            { content: { contains: q, mode: "insensitive" as const } },
            {
              tags: {
                some: {
                  tag: { name: { contains: q, mode: "insensitive" as const } },
                },
              },
            },
          ],
        }
      : {}),
  };
}

function listOrder(sort: ArticleSort, order: SortOrder) {
  return sort === "published"
    ? // Most saved pages declare no published date; they belong at the end
      // under either direction rather than crowding out the ones that do.
      [{ publishedAt: { sort: order, nulls: "last" as const } }, { id: "desc" as const }]
    : [{ savedAt: order }, { id: "desc" as const }];
}

/**
 * List a user's articles with keyset pagination (cursor = id of the last item
 * of the previous page). q matches title/excerpt/siteName, case-insensitive.
 *
 * Sorted by save date (default) or published date, in either direction. The
 * trailing `id` tiebreaker is what keeps the cursor correct under every
 * ordering — without a unique last key, keyset pagination can skip or repeat
 * rows that share a timestamp.
 */
export async function listArticles({
  userId,
  state,
  starred,
  q,
  tagId,
  sort = DEFAULT_SORT,
  order = DEFAULT_ORDER,
  cursor,
  limit = DEFAULT_LIST_LIMIT,
}: ListArticlesParams): Promise<ListArticlesResult> {
  const take = Math.min(Math.max(limit, 1), MAX_LIST_LIMIT);

  const rows = await prisma.article.findMany({
    where: listFilter({ userId, state, starred, q, tagId }),
    orderBy: listOrder(sort, order),
    select: LIST_SELECT,
    take: take + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  return {
    articles: page,
    nextCursor: hasMore ? page[page.length - 1].id : null,
  };
}

/**
 * Every id in a list, in list order.
 *
 * The paged endpoint is for drawing rows. A listen queue has to know what
 * comes after the last row the reader has scrolled to, and it has to know it
 * before they press play — the first utterance cannot wait on a request.
 */
export async function listArticleIds({
  userId,
  state,
  starred,
  q,
  tagId,
  sort = DEFAULT_SORT,
  order = DEFAULT_ORDER,
}: Omit<ListArticlesParams, "cursor" | "limit">): Promise<string[]> {
  const rows = await prisma.article.findMany({
    where: listFilter({ userId, state, starred, q, tagId }),
    orderBy: listOrder(sort, order),
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** Fetch a single article (with content), scoped to the owning user. */
export async function getArticle(
  id: string,
  userId: string,
): Promise<ArticleRow | null> {
  return prisma.article.findFirst({ where: { id, userId } });
}

export interface UpdateArticleInput {
  state?: ArticleState;
  starred?: boolean;
}

/**
 * Update state/starred, scoped to the owning user. Returns null if not found.
 *
 * The list columns only — not the article body. Star and read are toggles;
 * shipping the saved HTML back made a click wait on the whole text.
 */
export async function updateArticle(
  id: string,
  userId: string,
  input: UpdateArticleInput,
): Promise<ArticleListRow | null> {
  const existing = await prisma.article.findFirst({
    where: { id, userId },
    select: { id: true, readAt: true },
  });
  if (!existing) return null;

  return prisma.article.update({
    where: { id: existing.id },
    data: {
      ...(input.state !== undefined
        ? {
            state: input.state,
            // Track first archive time as readAt; clear it on unarchive.
            readAt:
              input.state === "ARCHIVED"
                ? (existing.readAt ?? new Date())
                : null,
          }
        : {}),
      ...(input.starred !== undefined ? { starred: input.starred } : {}),
    },
    select: LIST_SELECT,
  });
}

/** Delete an article, scoped to the owning user. Returns false if not found. */
export async function deleteArticle(id: string, userId: string): Promise<boolean> {
  const { count } = await prisma.article.deleteMany({ where: { id, userId } });
  return count > 0;
}

/** The saved article, plus whether it was newly created (vs. a re-save). */
export type SavedArticle = ArticleRow & {
  created: boolean;
  /**
   * The row exists, but its text is still being fetched. Share-target saves
   * use this so the confirmation can paint before extraction finishes.
   */
  pendingExtraction: boolean;
};

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

async function resaveExisting(
  userId: string,
  url: string,
): Promise<ArticleRow | null> {
  const existing = await prisma.article.findUnique({
    where: { userId_url: { userId, url } },
    select: { id: true },
  });
  if (!existing) return null;
  return prisma.article.update({
    where: { id: existing.id },
    data: { state: "UNREAD", savedAt: new Date(), readAt: null },
  });
}

export interface SaveArticleOptions {
  /**
   * Insert a stub and return immediately. The caller fetches the article text
   * afterwards (share-target saves do this after the response is sent).
   */
  deferExtraction?: boolean;
  /**
   * Collection names to add on top of the ones the app assigns. Already
   * attached tags are left as they are.
   */
  collections?: readonly string[];
}

async function addCollections(
  userId: string,
  articleId: string,
  collections: readonly string[] | undefined,
): Promise<void> {
  if (!collections || collections.length === 0) return;
  await attachNamedCollections(userId, articleId, collections);
}

/**
 * Save a URL for a user: extract + create. If the URL was already saved,
 * un-archive it and bump savedAt instead (no re-extraction; created=false).
 * On extraction failure, save a stub with extractionFailed=true and
 * title = hostname.
 *
 * `deferExtraction` inserts that stub and returns without fetching the page,
 * so a share-target confirmation can render immediately. The caller is then
 * responsible for filling the text in.
 *
 * Throws ExtractionError("invalid-url") if the URL is not http(s).
 */
export async function saveArticleFromUrl(
  userId: string,
  url: string,
  options?: SaveArticleOptions,
): Promise<SavedArticle> {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new ExtractionError("invalid-url", `Not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ExtractionError("invalid-url", `Unsupported scheme: ${parsed.protocol}`);
  }
  const normalizedUrl = parsed.toString();
  const collections = options?.collections;

  async function done(
    row: ArticleRow,
    created: boolean,
    pendingExtraction: boolean,
    runAi: boolean,
  ): Promise<SavedArticle> {
    // Before classification starts, so a name the caller asked for is already
    // on the article when the classifier attaches its own topics.
    await addCollections(userId, row.id, collections);
    if (runAi) void runAiTasksOnSave(row.id, userId);
    return { ...row, created, pendingExtraction };
  }

  const resaved = await resaveExisting(userId, normalizedUrl);
  if (resaved) return done(resaved, false, false, false);

  if (options?.deferExtraction) {
    try {
      const row = await prisma.article.create({
        data: {
          userId,
          url: normalizedUrl,
          title: parsed.hostname,
          content: "",
        },
      });
      return done(row, true, true, false);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const raced = await resaveExisting(userId, normalizedUrl);
        if (raced) return done(raced, false, false, false);
      }
      throw err;
    }
  }

  let data: {
    title: string;
    siteName: string | null;
    author: string | null;
    excerpt: string | null;
    content: string;
    wordCount: number;
    readingMinutes: number;
    leadImageUrl: string | null;
    publishedAt: Date | null;
    lang: string | null;
    extractionFailed: boolean;
    extractionError: string | null;
    isProduct: boolean;
    hasEmbeddedMedia: boolean;
  };
  /** Signals only visible during extraction; absent when extraction failed. */
  let signals = { isProduct: false, hasEmbeddedMedia: false };
  let storedUrl = normalizedUrl;

  try {
    const { signals: extractedSignals, url: finalUrl, ...extracted } =
      await extractArticle(normalizedUrl);
    storedUrl = urlAfterRedirect(normalizedUrl, finalUrl);
    const flags = extractionFlags(extracted);
    data = { ...extracted, ...flags, ...extractedSignals };
    signals = extractedSignals;
    if (flags.extractionError) {
      console.info(
        JSON.stringify({
          event: "extraction-failure",
          host: articleHost(normalizedUrl),
          code: flags.extractionError,
        }),
      );
    }
  } catch (err) {
    const code = extractionErrorCode(err);
    data = {
      title: parsed.hostname,
      siteName: null,
      author: null,
      excerpt: null,
      content: "",
      wordCount: 0,
      readingMinutes: 0,
      leadImageUrl: null,
      publishedAt: null,
      lang: null,
      extractionFailed: true,
      extractionError: code,
      isProduct: false,
      hasEmbeddedMedia: false,
    };
    console.info(
      JSON.stringify({
        event: "extraction-failure",
        host: articleHost(normalizedUrl),
        code,
      }),
    );
  }

  try {
    const row = await prisma.article.create({
      data: { userId, ...data, url: storedUrl },
    });

    // Deterministic tags are cheap and awaited, so the article is already
    // categorized by the time the save returns.
    await applyAutoTags(
      userId,
      row.id,
      autoTagsFor({
        url: storedUrl,
        wordCount: data.wordCount,
        content: data.content,
        leadImageUrl: data.leadImageUrl,
        lang: data.lang,
        extractionFailed: data.extractionFailed,
        ...signals,
      }),
    );

    return done(row, true, false, true);
  } catch (err) {
    // Lost a race with a concurrent save of the same page: fall back to re-save.
    // The conflict is on the address after redirects, not the link that was pasted.
    if (isUniqueConstraintError(err)) {
      const raced = await resaveExisting(userId, storedUrl);
      if (raced) return done(raced, false, false, false);
    }
    throw err;
  }
}

export interface TextArticleInput {
  text: unknown;
  title?: unknown;
  author?: unknown;
}

/**
 * Save article text that has no page.
 *
 * Nothing is fetched. The row has no source link. Length and language tags
 * are applied immediately, then the caller's collections, then the same
 * background summary and topic classification a URL save runs.
 *
 * The same text saved again is the existing article: it is un-archived, and
 * any new collection names are added. The title and body stay as first saved.
 */
export async function saveArticleFromText(
  userId: string,
  input: TextArticleInput,
  collections?: readonly string[],
): Promise<SavedArticle> {
  const prepared = prepareTextArticle(input);

  async function done(
    row: ArticleRow,
    created: boolean,
    runAi: boolean,
  ): Promise<SavedArticle> {
    await addCollections(userId, row.id, collections);
    if (runAi) void runAiTasksOnSave(row.id, userId);
    return { ...row, created, pendingExtraction: false };
  }

  const resaved = await resaveExisting(userId, prepared.url);
  if (resaved) return done(resaved, false, false);

  try {
    const row = await prisma.article.create({
      data: {
        userId,
        url: prepared.url,
        title: prepared.title,
        author: prepared.author,
        excerpt: prepared.excerpt,
        content: prepared.content,
        wordCount: prepared.wordCount,
        readingMinutes: prepared.readingMinutes,
        lang: prepared.lang,
      },
    });

    await applyAutoTags(
      userId,
      row.id,
      autoTagsFor({
        url: prepared.url,
        wordCount: prepared.wordCount,
        content: prepared.content,
        leadImageUrl: null,
        lang: prepared.lang,
        extractionFailed: false,
        isProduct: false,
        hasEmbeddedMedia: false,
      }),
    );

    return done(row, true, true);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const raced = await resaveExisting(userId, prepared.url);
      if (raced) return done(raced, false, false);
    }
    throw err;
  }
}
