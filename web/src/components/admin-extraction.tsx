"use client";

import { useEffect, useState } from "react";

interface Cluster {
  host: string;
  error: string;
  count: number;
  sampleUrl: string;
}

/**
 * Hosts the daily retry could not recover. Empty is the normal state.
 * A row here is what a code change to the extractor is for.
 */
export function AdminExtraction() {
  const [clusters, setClusters] = useState<Cluster[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/extraction-report");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { clusters?: Cluster[] };
        if (!cancelled) setClusters(body.clusters ?? []);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load the report");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return (
      <p className="mt-4 text-sm text-red-600" data-testid="admin-extraction-error">
        {error}
      </p>
    );
  }
  if (!clusters) {
    return (
      <p className="mt-4 text-sm text-slate-500" data-testid="admin-extraction-loading">
        Loading…
      </p>
    );
  }
  if (clusters.length === 0) {
    return (
      <p className="mt-4 text-sm text-slate-600" data-testid="admin-extraction-empty">
        No site is still failing after the automatic retries.
      </p>
    );
  }

  return (
    <ul className="mt-4 divide-y divide-slate-200" data-testid="admin-extraction-clusters">
      {clusters.map((cluster) => (
        <li key={`${cluster.host}:${cluster.error}`} className="py-3 text-sm">
          <p className="font-medium text-slate-900">
            {cluster.host}{" "}
            <span className="font-normal text-slate-500">
              {cluster.count.toLocaleString()} articles · {cluster.error}
            </span>
          </p>
          <a
            href={cluster.sampleUrl}
            className="mt-1 block truncate text-slate-600 underline underline-offset-2"
            target="_blank"
            rel="noopener noreferrer"
          >
            {cluster.sampleUrl}
          </a>
        </li>
      ))}
    </ul>
  );
}
