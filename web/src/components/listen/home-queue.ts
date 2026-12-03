/**
 * The Home list, remembered so Listen can treat it as a playlist.
 *
 * Home draws a page at a time. The queue needs every id, in the same order,
 * and it needs them before the click: the first utterance has to happen
 * inside the gesture. The list publishes what is on screen immediately, then
 * replaces it with the full id list when that arrives.
 *
 * Opening an article from Home records which row it was. That is what lets
 * the standalone reader — where Home is no longer on screen — keep going
 * through the list. An article opened from anywhere else does not.
 */

const STORAGE_KEY = "stash:home-listen";

export interface HomeListenSnapshot {
  /** Search and sort that produced `articleIds`. Empty string means the default. */
  q: string;
  sort: string;
  order: string;
  articleIds: string[];
  /**
   * The row opened from Home. Required once the reader has left `/`, because
   * the standalone article page is also where Read, Starred, and collections
   * send you.
   */
  openedId: string | null;
}

export interface HomeQueueMatch {
  articleIds: string[];
  index: number;
  q: string;
  sort: string;
  order: string;
}

let memory: HomeListenSnapshot | null = null;
/** Query whose stored ids are the complete list, so a scrolled page cannot shrink it. */
let fullToken: string | null = null;

function tokenOf(list: { q: string; sort: string; order: string }): string {
  return `${list.q}\n${list.sort}\n${list.order}`;
}

function persist(next: HomeListenSnapshot | null): void {
  memory = next;
  try {
    if (next) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private mode — the in-memory copy still covers this document.
  }
}

function validSnapshot(value: unknown): HomeListenSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Partial<HomeListenSnapshot>;
  if (!Array.isArray(record.articleIds)) return null;
  if (!record.articleIds.every((id) => typeof id === "string")) return null;
  return {
    q: typeof record.q === "string" ? record.q : "",
    sort: typeof record.sort === "string" ? record.sort : "",
    order: typeof record.order === "string" ? record.order : "",
    articleIds: record.articleIds,
    openedId: typeof record.openedId === "string" ? record.openedId : null,
  };
}

export function readHomeListen(): HomeListenSnapshot | null {
  if (memory) return memory;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    memory = validSnapshot(JSON.parse(raw));
    return memory;
  } catch {
    return null;
  }
}

/**
 * Ids currently drawn. A longer stored list for the same query is kept: the
 * full fetch, or a page the reader already scrolled, must not be replaced by
 * the first screenful.
 */
export function publishHomePage(list: Omit<HomeListenSnapshot, "openedId">): void {
  const token = tokenOf(list);
  if (fullToken && fullToken !== token) fullToken = null;
  const current = readHomeListen();
  const same = current !== null && tokenOf(current) === token;
  if (!same || !current) {
    if (fullToken === token) fullToken = null;
    persist({ ...list, openedId: null });
    return;
  }

  const pageIsPrefix =
    current.articleIds.length >= list.articleIds.length &&
    list.articleIds.every((id, index) => current.articleIds[index] === id);
  if (pageIsPrefix) return;

  // The screen gained a row the stored list does not start with. The stored
  // order is stale, including a fetch that claimed to be complete.
  fullToken = null;
  persist({ ...list, openedId: current.openedId });
}

/** The complete order for this query. Replaces whatever page was published. */
export function publishHomeFull(list: Omit<HomeListenSnapshot, "openedId">): void {
  const current = readHomeListen();
  const same = current !== null && tokenOf(current) === tokenOf(list);
  fullToken = tokenOf(list);
  persist({ ...list, openedId: same ? current.openedId : null });
}

export function markOpenedFromHome(articleId: string): void {
  const current = readHomeListen();
  if (!current || current.openedId === articleId) return;
  persist({ ...current, openedId: articleId });
}

/** The reader left Home for some other list. A later listen must not inherit it. */
export function forgetHomeListenOrigin(): void {
  const current = readHomeListen();
  if (!current || current.openedId === null) return;
  persist({ ...current, openedId: null });
}

export function resetHomeListen(): void {
  fullToken = null;
  persist(null);
}

/**
 * The Home queue for this article, or null when Home is not where it was opened.
 *
 * On `/` the list is on screen, so whichever row is playing joins that order.
 * On `/article/[id]` it joins only when that row was the one opened from Home.
 */
export function homeQueueForArticle(
  snapshot: HomeListenSnapshot | null,
  articleId: string,
  location: { pathname: string; search: string },
): HomeQueueMatch | null {
  if (!snapshot) return null;
  const index = snapshot.articleIds.indexOf(articleId);
  if (index < 0) return null;

  const params = new URLSearchParams(location.search);
  const onHome = location.pathname === "/";
  const openedThis =
    location.pathname === `/article/${articleId}` && snapshot.openedId === articleId;
  if (!onHome && !openedThis) return null;

  if (onHome) {
    if ((params.get("q") ?? "").trim() !== snapshot.q) return null;
    if ((params.get("sort") ?? "") !== snapshot.sort) return null;
    if ((params.get("order") ?? "") !== snapshot.order) return null;
  }

  return {
    articleIds: snapshot.articleIds,
    index,
    q: snapshot.q,
    sort: snapshot.sort,
    order: snapshot.order,
  };
}
