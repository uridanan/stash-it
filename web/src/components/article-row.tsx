"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useLayoutEffect, useRef, useState } from "react";

import { announceArticleFlags } from "@/components/article-read";
import {
  forgetHomeListenOrigin,
  markOpenedFromHome,
} from "@/components/listen/home-queue";
import { SelectCheckbox, useLongPressSelect, useSelection } from "@/components/article-selection";
import { CheckIcon, TrashIcon } from "@/components/icons";
import { TagChips } from "@/components/tag-chips";
import type { ArticleTagDTO } from "@/types";

export type ArticleRowData = {
  id: string;
  title: string;
  url: string | null;
  siteName: string | null;
  excerpt: string | null;
  /** http(s) picture from the article, already checked by the list mapper. */
  leadImageUrl: string | null;
  readingMinutes: number;
  savedAtLabel: string;
  starred: boolean;
  state: "UNREAD" | "ARCHIVED";
  tags: ArticleTagDTO[];
};

/** Height of the text itself, from the title to the last line, ignoring stretch. */
function contentHeight(text: HTMLElement): number {
  const first = text.firstElementChild;
  const last = text.lastElementChild;
  if (!(first instanceof HTMLElement) || !(last instanceof HTMLElement)) {
    return text.getBoundingClientRect().height;
  }
  const top = first.getBoundingClientRect().top;
  const bottom = last.getBoundingClientRect().bottom;
  return Math.max(0, bottom - top);
}

/**
 * Square lead picture. On a phone it stays a thumbnail (about 28% of the
 * card) and sits with the title. On the desktop list it grows with the text
 * block, up to half the row, so its bottom can meet the last line. The
 * file's own pixel size is ignored so it cannot stretch the row.
 */
function LeadImage({
  src,
  href,
  onClick,
  onError,
  textRef,
}: {
  src: string;
  href: string;
  onClick: (event: React.MouseEvent) => void;
  onError: () => void;
  textRef: React.RefObject<HTMLDivElement | null>;
}) {
  const frameRef = useRef<HTMLAnchorElement>(null);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const text = textRef.current;
    if (!frame || !text) return;

    const apply = () => {
      const row = frame.parentElement;
      if (!row) return;
      const style = getComputedStyle(row);
      const gap = parseFloat(style.columnGap || style.gap) || 0;
      const pad = parseFloat(style.paddingRight) || 0;
      const budget = Math.max(0, row.clientWidth - gap - pad);
      // Below the desktop split (lg), the card is the full screen. A square
      // half that wide crowds the title, so the thumbnail stays within
      // 25–30% of the card. At lg and up, half the row is the limit: a
      // square taller than that only makes the text wrap more, and the
      // picture can never catch the last line.
      const stacked = !window.matchMedia("(min-width: 1024px)").matches;
      const max = stacked
        ? Math.min(budget, Math.floor(row.clientWidth * 0.28))
        : Math.floor(budget / 2);
      const height = Math.min(max, Math.round(contentHeight(text)));
      if (frame.offsetWidth === height && frame.offsetHeight === height) return;
      const px = `${height}px`;
      frame.style.width = px;
      frame.style.height = px;
    };

    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(text);
    const media = window.matchMedia("(min-width: 1024px)");
    media.addEventListener("change", apply);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", apply);
    };
  }, [textRef]);

  return (
    <Link
      ref={frameRef}
      href={href}
      onClick={onClick}
      tabIndex={-1}
      aria-hidden
      className="relative z-0 block min-h-0 min-w-0 shrink-0 self-start overflow-hidden lg:self-end"
    >
      {/* Publisher images are arbitrary remote URLs. A plain img lets the
          browser fetch them; the image optimizer would proxy every host. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        draggable={false}
        onError={onError}
        className="absolute inset-0 h-full w-full rounded-lg bg-slate-100 object-cover ring-1 ring-slate-900/10"
      />
    </Link>
  );
}

export function ArticleRow({
  article,
  retain,
}: {
  article: ArticleRowData;
  /** Hide the row once it no longer belongs on this list. The open article stays. */
  retain?: "unread" | "archived" | "starred";
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const selected = searchParams.get("article") === article.id;
  const leadImageUrl =
    article.leadImageUrl && article.leadImageUrl !== failedImage
      ? article.leadImageUrl
      : null;
  // Present only inside a SelectionProvider — the lists that support picking
  // several articles at once.
  const selection = useSelection();
  const flag = selection?.flags[article.id];
  const starred = flag?.starred ?? article.starred;
  const archived = flag?.archived ?? article.state === "ARCHIVED";
  const picked = selection?.selected.has(article.id) ?? false;
  const press = useLongPressSelect(article.id);

  /**
   * Desktop split view (lg+): select into the reader pane instead of
   * navigating. Smaller screens keep the default /article/[id] navigation.
   * Modified clicks (new tab etc.) are left to the browser.
   */
  function handleOpen(e: React.MouseEvent) {
    if (press.interceptOpen(e)) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    // Record this before the phone follows the link off Home. A listen started
    // on the article page can then continue through the list it came from.
    if (pathname === "/") markOpenedFromHome(article.id);
    else forgetHomeListenOrigin();
    if (!window.matchMedia("(min-width: 1024px)").matches) return;
    e.preventDefault();
    const params = new URLSearchParams(searchParams);
    params.set("article", article.id);
    router.push(`${pathname}?${params}`, { scroll: false });
  }

  async function mutate(fn: () => Promise<Response>) {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fn();
      if (res.ok) {
        router.refresh();
      }
    } catch {
      // Leave the list as-is; the next refresh will reconcile.
    } finally {
      setBusy(false);
    }
  }

  async function patch(body: { state?: "unread" | "archived"; starred?: boolean }) {
    if (busy) return;
    const previous = { starred, archived };
    const next = {
      ...(body.starred !== undefined ? { starred: body.starred } : {}),
      ...(body.state !== undefined ? { archived: body.state === "archived" } : {}),
    };
    // Paint the teal highlight now. Refreshing would swap the open article
    // for the loading screen.
    selection?.setFlags([article.id], next);
    announceArticleFlags(article.id, {
      ...(body.starred !== undefined ? { starred: body.starred } : {}),
      ...(body.state !== undefined ? { read: body.state === "archived" } : {}),
    });
    setBusy(true);
    try {
      const res = await fetch(`/api/articles/${article.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      selection?.setFlags([article.id], previous);
      announceArticleFlags(article.id, {
        starred: previous.starred,
        read: previous.archived,
      });
    } finally {
      setBusy(false);
    }
  }

  function handleDelete() {
    if (!confirm("Delete this article? This cannot be undone.")) return;
    void mutate(() =>
      fetch(`/api/articles/${article.id}`, { method: "DELETE" })
    );
  }

  if (
    (retain === "unread" && archived) ||
    (retain === "archived" && !archived) ||
    (retain === "starred" && !starred)
  ) {
    return null;
  }

  return (
    <li
      data-testid="article-row"
      onPointerDown={press.rowProps.onPointerDown}
      onClickCapture={press.rowProps.onClickCapture}
      onContextMenu={press.rowProps.onContextMenu}
      className={`group relative border-b border-slate-200 py-4 last:border-b-0 ${press.rowProps.className} ${
        selected ? "lg:-mx-3 lg:rounded-lg lg:border-transparent lg:bg-violet-50 lg:px-3" : ""
      } ${picked ? "max-lg:bg-violet-200/70 lg:bg-violet-50/60" : ""}`}
    >
      <div className={`flex items-start gap-3 ${leadImageUrl ? "pr-4" : "pr-2"}`}>
        <div ref={textRef} className="min-w-0 flex-1">
        <Link
          href={`/article/${article.id}`}
          onClick={handleOpen}
          className="text-lg font-semibold leading-snug text-slate-900 hover:text-violet-700"
        >
          {article.title}
        </Link>
        <p className="mt-1 text-sm text-slate-500">
          {article.siteName && (
            <>
              {article.url ? (
                <a
                  href={article.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => event.stopPropagation()}
                  title={`Open on ${article.siteName}`}
                  className="hover:text-violet-700 hover:underline"
                >
                  {article.siteName}
                </a>
              ) : (
                <span>{article.siteName}</span>
              )}
              {" · "}
            </>
          )}
          <span>{article.readingMinutes} min read</span>
          <span> · {article.savedAtLabel}</span>
          {starred && (
            <span className="text-violet-700"> · ★</span>
          )}
        </p>
        {article.excerpt && (
          <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-slate-600">
            {article.excerpt}
          </p>
        )}
        {article.tags.length > 0 && (
          <div className="mt-1.5">
            <TagChips tags={article.tags} max={4} />
          </div>
        )}
        </div>
        {leadImageUrl && (
          <LeadImage
            src={leadImageUrl}
            href={`/article/${article.id}`}
            onClick={handleOpen}
            onError={() => setFailedImage(leadImageUrl)}
            textRef={textRef}
          />
        )}
      </div>

      <div className="pointer-events-none hidden items-center gap-1 lg:absolute lg:right-0 lg:top-3 lg:z-10 lg:flex lg:rounded-lg lg:border lg:border-slate-200 lg:bg-white lg:px-1 lg:py-0.5 lg:opacity-0 lg:shadow-sm lg:transition-opacity lg:group-hover:pointer-events-auto lg:group-hover:opacity-100 lg:group-focus-within:pointer-events-auto lg:group-focus-within:opacity-100">
        <button
          type="button"
          disabled={busy}
          onClick={() => patch({ starred: !starred })}
          title={starred ? "Unstar" : "Star"}
          aria-label={starred ? "Unstar" : "Star"}
          className={`flex h-12 w-12 items-center justify-center rounded-lg text-xl transition-colors hover:bg-slate-100 disabled:opacity-50 ${
            starred
              ? "!text-violet-700 hover:!bg-violet-50"
              : "text-slate-400 hover:text-slate-600"
          }`}
        >
          {starred ? "★" : "☆"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => patch({ state: archived ? "unread" : "archived" })}
          title={archived ? "Mark as unread" : "Mark as read"}
          aria-label={archived ? "Mark as unread" : "Mark as read"}
          // One control, two states: the tick carries the read/unread status
          // in its colour rather than needing a second button beside it.
          className={`flex h-12 w-12 items-center justify-center rounded-lg transition-colors hover:bg-slate-100 disabled:opacity-50 ${
            archived
              ? "!text-violet-700 hover:!bg-violet-50"
              : "!text-slate-300 hover:!text-slate-400"
          }`}
        >
          <CheckIcon strokeWidth={archived ? 3.4 : 1.6} />
        </button>
        <SelectCheckbox
          articleId={article.id}
          className="hidden h-12 w-12 shrink-0 items-center justify-center lg:flex"
        />
        <button
          type="button"
          disabled={busy}
          onClick={handleDelete}
          title="Delete"
          aria-label="Delete"
          className="flex h-12 w-12 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
        >
          <TrashIcon />
        </button>
      </div>
    </li>
  );
}
