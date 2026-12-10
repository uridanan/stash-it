import { NextResponse } from "next/server";

import { requireUser } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { unresolvedClusters } from "@/lib/extraction-clusters";

/**
 * Hosts whose articles still fail after the automatic retries.
 *
 * The daily watch writes the reasons. This is what the scheduled agent reads
 * before deciding whether to change the extractor. An empty list means there
 * is nothing to fix. Authenticated like the rest of the API: a session, or
 * `Authorization: Bearer stash_...`.
 */
export async function GET(req: Request) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rows = await prisma.article.findMany({
    where: {
      userId: user.userId,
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
    orderBy: { savedAt: "desc" },
  });

  return NextResponse.json({
    generatedAt: new Date().toISOString(),
    clusters: unresolvedClusters(rows),
  });
}
