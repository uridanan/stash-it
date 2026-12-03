import { beforeEach, describe, expect, it } from "vitest";

import {
  forgetHomeListenOrigin,
  homeQueueForArticle,
  markOpenedFromHome,
  publishHomeFull,
  publishHomePage,
  readHomeListen,
  resetHomeListen,
  type HomeListenSnapshot,
} from "@/components/listen/home-queue";

const snapshot: HomeListenSnapshot = {
  q: "",
  sort: "",
  order: "",
  articleIds: ["a", "b", "c"],
  openedId: "b",
};

beforeEach(() => {
  resetHomeListen();
});

describe("homeQueueForArticle", () => {
  it("starts at the open article while Home is on screen", () => {
    expect(
      homeQueueForArticle(snapshot, "b", { pathname: "/", search: "" }),
    ).toMatchObject({ index: 1, articleIds: ["a", "b", "c"] });
  });

  it("keeps the list when that article was opened from Home", () => {
    expect(
      homeQueueForArticle(snapshot, "b", {
        pathname: "/article/b",
        search: "",
      }),
    ).toMatchObject({ index: 1 });
  });

  it("stays a single track when the article was not opened from Home", () => {
    expect(
      homeQueueForArticle({ ...snapshot, openedId: null }, "b", {
        pathname: "/article/b",
        search: "",
      }),
    ).toBeNull();
    expect(
      homeQueueForArticle(snapshot, "a", {
        pathname: "/article/a",
        search: "",
      }),
    ).toBeNull();
  });

  it("ignores Home when the article was opened from another list", () => {
    expect(
      homeQueueForArticle(snapshot, "b", {
        pathname: "/tags/queue",
        search: "?article=b",
      }),
    ).toBeNull();
    expect(
      homeQueueForArticle(snapshot, "b", {
        pathname: "/archive",
        search: "?article=b",
      }),
    ).toBeNull();
  });

  it("requires the search and sort on screen to be the ones that were stored", () => {
    expect(
      homeQueueForArticle(snapshot, "b", { pathname: "/", search: "?q=osprey" }),
    ).toBeNull();
    expect(
      homeQueueForArticle(
        { ...snapshot, q: "osprey", sort: "published", order: "asc" },
        "c",
        { pathname: "/", search: "?q=osprey&sort=published&order=asc" },
      ),
    ).toMatchObject({ index: 2, q: "osprey", sort: "published", order: "asc" });
  });

  it("returns null when the article is not in the list", () => {
    expect(
      homeQueueForArticle(snapshot, "missing", { pathname: "/", search: "" }),
    ).toBeNull();
  });
});

describe("publishing the Home list", () => {
  it("keeps a complete list when a shorter page is published again", () => {
    publishHomePage({ q: "", sort: "", order: "", articleIds: ["a", "b"] });
    markOpenedFromHome("b");
    publishHomeFull({ q: "", sort: "", order: "", articleIds: ["a", "b", "c"] });
    publishHomePage({ q: "", sort: "", order: "", articleIds: ["a", "b"] });

    expect(readHomeListen()).toMatchObject({
      articleIds: ["a", "b", "c"],
      openedId: "b",
    });
  });

  it("replaces the list when the screen shows a new order", () => {
    publishHomeFull({ q: "", sort: "", order: "", articleIds: ["a", "b", "c"] });
    markOpenedFromHome("b");
    publishHomePage({ q: "", sort: "", order: "", articleIds: ["d", "a"] });

    expect(readHomeListen()?.articleIds).toEqual(["d", "a"]);
    expect(readHomeListen()?.openedId).toBe("b");
  });

  it("drops the opened row when the query changes", () => {
    publishHomePage({ q: "", sort: "", order: "", articleIds: ["a"] });
    markOpenedFromHome("a");
    publishHomePage({ q: "osprey", sort: "", order: "", articleIds: ["a"] });

    expect(readHomeListen()?.openedId).toBeNull();
    expect(readHomeListen()?.q).toBe("osprey");
  });

  it("forgets where the article was opened without dropping the order", () => {
    publishHomeFull({ q: "", sort: "", order: "", articleIds: ["a", "b"] });
    markOpenedFromHome("a");
    forgetHomeListenOrigin();

    expect(readHomeListen()).toMatchObject({
      articleIds: ["a", "b"],
      openedId: null,
    });
  });
});
