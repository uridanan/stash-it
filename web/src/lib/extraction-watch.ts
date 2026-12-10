import { prisma } from "@/lib/db";
import { extractArticle } from "@/lib/extract";
import { autoTagsFor } from "@/lib/auto-tags";
import { applyAutoTags } from "@/lib/tags";
import {
  EXTRACTOR_REVISION,
  MAX_PER_HOST,
  articleHost,
  decideAttempt,
  hostsToRetry,
  isRetryCandidate,
  unresolvedClusters,
  type WatchedArticle,
} from "@/lib/extraction-clusters";
import { extractionErrorCode, extractionFlags } from "@/lib/extraction-quality";
import { urlAfterRedirect } from "@/lib/source-url";

const SYSTEM_ID = "system";
const DELAY_MS = 400;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 60_000;

let started = false;

/**
 * One daily pass over hosts that are failing the same way.
 *
 * Started with the server. `EXTRACT_RETRY=false` keeps the e2e server from
 * fetching anything. A claim on the system row stops a second instance from
 * running the same pass.
 */
export function startExtractionWatch(): void {
  if (started || process.env.EXTRACT_RETRY === "false") return;
  started = true;
  const tick = () => {
    void runExtractionWatch().catch((err) => {
      console.error("Extraction watch failed:", err);
    });
  };
  setTimeout(tick, FIRST_CHECK_MS);
  setInterval(tick, CHECK_EVERY_MS);
}

/** Resets retry budgets when the extractor revision changes, then claims the daily run. */
export async function runExtractionWatch(): Promise<void> {
  await syncRevision();
  const claimed = await claimRun();
  if (!claimed) return;
  try {
    await retryOpenClusters();
  } catch (err) {
    await prisma.systemSettings
      .update({ where: { id: SYSTEM_ID }, data: { extractionRetryAt: null } })
      .catch(() => {});
    throw err;
  }
}

async function syncRevision(): Promise<void> {
  const settings = await prisma.systemSettings.findUnique({
    where: { id: SYSTEM_ID },
    select: { extractionRevision: true },
  });
  if (!settings || settings.extractionRevision === EXTRACTOR_REVISION) return;
  await prisma.article.updateMany({
    where: { extractionError: { not: null } },
    data: { extractionAttempts: 0 },
  });
  await prisma.systemSettings.update({
    where: { id: SYSTEM_ID },
    data: { extractionRevision: EXTRACTOR_REVISION },
  });
}

async function claimRun(): Promise<boolean> {
  const count = await prisma.$executeRaw`
    UPDATE "SystemSettings"
    SET "extractionRetryAt" = CURRENT_TIMESTAMP
    WHERE "id" = ${SYSTEM_ID}
      AND (
        "extractionRetryAt" IS NULL
        OR "extractionRetryAt" < CURRENT_TIMESTAMP - INTERVAL '20 hours'
      )
  `;
  return count > 0;
}

async function retryOpenClusters(): Promise<void> {
  const rows = await prisma.article.findMany({
    where: {
      extractionError: { not: null },
      extractionAttempts: { lt: 3 },
      NOT: { url: { startsWith: "stash-text:" } },
    },
    select: {
      id: true,
      url: true,
      userId: true,
      content: true,
      wordCount: true,
      extractionFailed: true,
      extractionError: true,
      extractionAttempts: true,
    },
  });
  const open = rows.filter(isRetryCandidate);
  const hosts = new Set(hostsToRetry(open));
  const perHost = new Map<string, number>();
  const chosen: WatchedArticle[] = [];
  for (const row of open) {
    const host = articleHost(row.url);
    if (!host || !hosts.has(host)) continue;
    const used = perHost.get(host) ?? 0;
    if (used >= MAX_PER_HOST) continue;
    perHost.set(host, used + 1);
    chosen.push(row);
  }

  for (const article of chosen) {
    await refetchOne(article);
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  }

  const exhausted = await prisma.article.findMany({
    where: {
      extractionError: { not: null },
      extractionAttempts: { gte: 3 },
    },
    select: {
      id: true,
      url: true,
      userId: true,
      content: true,
      wordCount: true,
      extractionFailed: true,
      extractionError: true,
      extractionAttempts: true,
    },
  });
  const clusters = unresolvedClusters(exhausted);
  console.info(
    JSON.stringify({
      event: "extraction-watch",
      retried: chosen.length,
      hosts: [...hosts],
      unresolved: clusters.map((cluster) => ({
        host: cluster.host,
        error: cluster.error,
        count: cluster.count,
      })),
    }),
  );
}

async function refetchOne(article: WatchedArticle): Promise<void> {
  const host = articleHost(article.url);
  try {
    const { signals, url: finalUrl, ...extracted } = await extractArticle(article.url);
    const storedUrl = urlAfterRedirect(article.url, finalUrl);
    const flags = extractionFlags(extracted);
    const decision = decideAttempt(article, {
      ok: true,
      wordCount: extracted.wordCount,
      error: flags.extractionError,
      failed: flags.extractionFailed,
    });
    const contentUpdate = decision.replaceContent
      ? { ...extracted, ...signals, url: storedUrl }
      : {};
    try {
      await prisma.article.update({
        where: { id: article.id },
        data: {
          extractionFailed: decision.extractionFailed,
          extractionError: decision.extractionError,
          extractionAttempts: decision.extractionAttempts,
          extractionAttemptedAt: new Date(),
          ...contentUpdate,
        },
      });
    } catch (err) {
      if (!isUniqueConstraintError(err) || !("url" in contentUpdate)) throw err;
      const withoutUrl = Object.fromEntries(
        Object.entries(contentUpdate).filter(([key]) => key !== "url"),
      );
      await prisma.article.update({
        where: { id: article.id },
        data: {
          extractionFailed: decision.extractionFailed,
          extractionError: decision.extractionError,
          extractionAttempts: decision.extractionAttempts,
          extractionAttemptedAt: new Date(),
          ...withoutUrl,
        },
      });
    }
    if (decision.replaceContent) {
      await applyAutoTags(
        article.userId,
        article.id,
        autoTagsFor({
          url: storedUrl,
          wordCount: extracted.wordCount,
          content: extracted.content,
          leadImageUrl: extracted.leadImageUrl,
          lang: extracted.lang,
          extractionFailed: decision.extractionFailed,
          ...signals,
        }),
      );
    }
    if (decision.extractionError) {
      logFailure(host, decision.extractionError);
    }
  } catch (err) {
    const code = extractionErrorCode(err);
    const decision = decideAttempt(article, { ok: false, error: code });
    await prisma.article.update({
      where: { id: article.id },
      data: {
        extractionFailed: decision.extractionFailed,
        extractionError: decision.extractionError,
        extractionAttempts: decision.extractionAttempts,
        extractionAttemptedAt: new Date(),
      },
    });
    logFailure(host, code);
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

function logFailure(host: string | null, code: string): void {
  console.info(JSON.stringify({ event: "extraction-failure", host, code }));
}
