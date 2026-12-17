/**
 * Enumerate every document in an organization, root-level and folder-nested.
 *
 * The documents relationship endpoint returns ONLY root-level documents by
 * default. It used to accept `filter[document-folder-id][ne]=null` for the
 * folder-nested ones, but IT Glue now ignores that operator and returns the
 * root documents again (observed live 2026-12-17), which silently hid every
 * document that lives in a folder. An exact `filter[document-folder-id]=<id>`
 * still works, so the crawl lists the organization's folders (the folder
 * endpoint returns nested folders too) and queries each one.
 */

import type { ITGlueClient } from "./client.js";
import type { Document, DocumentFolder } from "./types.js";

/** Folder queries run in parallel, bounded to stay well under IT Glue's rate limit. */
const FOLDER_CONCURRENCY = 6;
/** Crawl results are reused briefly so paging through a listing doesn't re-crawl. */
const CACHE_TTL_MS = 2 * 60_000;

export interface DocumentCrawl {
  items: Document[];
  /** False when a per-query cap cut the crawl short. */
  scannedAll: boolean;
}

const cache = new WeakMap<ITGlueClient, Map<number, { at: number; crawl: Promise<DocumentCrawl> }>>();

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function crawl(client: ITGlueClient, organizationId: number): Promise<DocumentCrawl> {
  const base = `/organizations/${organizationId}/relationships`;
  const [root, folders] = await Promise.all([
    client.getAllPages<Document>(`${base}/documents`),
    client.getAllPages<DocumentFolder>(`${base}/document_folders`),
  ]);

  const perFolder = await mapLimit(folders.items, FOLDER_CONCURRENCY, (folder) =>
    client.getAllPages<Document>(`${base}/documents`, {
      "filter[document-folder-id]": String(folder.id),
    })
  );

  const seen = new Set<string>();
  const items: Document[] = [];
  for (const doc of [root, ...perFolder].flatMap((scan) => scan.items)) {
    if (!seen.has(doc.id)) {
      seen.add(doc.id);
      items.push(doc);
    }
  }
  return {
    items,
    scannedAll: root.scannedAll && folders.scannedAll && perFolder.every((scan) => scan.scannedAll),
  };
}

/**
 * Every document in the organization (root + all folders), de-duplicated.
 * Pass `fresh: true` to bypass the short-lived cache (the indexer does).
 */
export function collectOrganizationDocuments(
  client: ITGlueClient,
  organizationId: number,
  options: { fresh?: boolean } = {}
): Promise<DocumentCrawl> {
  let byOrg = cache.get(client);
  if (!byOrg) {
    byOrg = new Map();
    cache.set(client, byOrg);
  }
  const hit = byOrg.get(organizationId);
  if (!options.fresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.crawl;

  const pending = crawl(client, organizationId);
  byOrg.set(organizationId, { at: Date.now(), crawl: pending });
  pending.catch(() => byOrg!.delete(organizationId));
  return pending;
}

/** Sort documents locally by a JSON:API-style sort string ("name", "-updated_at"). */
export function sortDocuments(documents: Document[], sort?: string): Document[] {
  if (!sort) return documents;
  const descending = sort.startsWith("-");
  const field = sort.replace(/^-/, "").replace(/-/g, "_");
  const value = (doc: Document) => String((doc as Record<string, unknown>)[field] ?? "");
  return [...documents].sort((a, b) => {
    const cmp = value(a).localeCompare(value(b), undefined, { numeric: true, sensitivity: "base" });
    return descending ? -cmp : cmp;
  });
}
