import { NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import {
  listArticleIds,
  parseArticleState,
  parseOrder,
  parseSort,
} from "@/lib/articles";

export const dynamic = "force-dynamic";

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

/**
 * Ordered ids for one list.
 *
 * The paged article list is what the screen draws. Listen mode needs the
 * whole order up front, including rows the reader has not scrolled to yet.
 */
export async function GET(req: Request) {
  const user = await requireUser(req);
  if (!user) return jsonError("Unauthorized", 401);

  const params = new URL(req.url).searchParams;

  let state: ReturnType<typeof parseArticleState> | undefined;
  const stateParam = params.get("state");
  if (stateParam !== null) {
    const parsed = parseArticleState(stateParam);
    if (!parsed) {
      return jsonError("Invalid state: expected 'unread' or 'archived'", 400);
    }
    state = parsed;
  }

  let starred: boolean | undefined;
  const starredParam = params.get("starred");
  if (starredParam !== null) {
    if (starredParam === "1" || starredParam === "true") starred = true;
    else if (starredParam === "0" || starredParam === "false") starred = false;
    else return jsonError("Invalid starred: expected 1 or 0", 400);
  }

  const sortParam = params.get("sort");
  const sort = sortParam === null ? undefined : parseSort(sortParam);
  if (sort === null) {
    return jsonError("Invalid sort: expected 'added' or 'published'", 400);
  }

  const orderParam = params.get("order");
  const order = orderParam === null ? undefined : parseOrder(orderParam);
  if (order === null) {
    return jsonError("Invalid order: expected 'asc' or 'desc'", 400);
  }

  const ids = await listArticleIds({
    userId: user.userId,
    state: state ?? undefined,
    starred,
    q: params.get("q") ?? undefined,
    sort,
    order,
  });
  return NextResponse.json({ ids });
}
