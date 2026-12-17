/**
 * Indexing pipeline shared by the build tool, the IT Glue webhook, the manual
 * /index/refresh endpoint, and the post-write self-refresh hook.
 */

import type { ITGlueClient } from "../itglue/client.js";
import type { Document, DocumentSection } from "../itglue/types.js";
import { htmlToText } from "../format.js";
import { collectOrganizationDocuments as crawlDocuments } from "../itglue/document-crawl.js";
import type { Embedder } from "./embeddings.js";
import type { IndexEntry, VectorIndex } from "./store.js";

/** Title + body passed to the embedding model is capped to stay in token limits. */
const EMBED_TEXT_LIMIT = 8_000;
/** Documents embedded per batch while crawling. */
const CRAWL_CHUNK = 20;

export interface IndexerDeps {
  client: ITGlueClient;
  embedder: Embedder;
  index: VectorIndex;
}

/** Fetch all sections of a document and return their combined plain text. */
export async function documentPlainText(
  client: ITGlueClient,
  documentId: string
): Promise<string> {
  try {
    const sections = await client.getMany<DocumentSection>(
      `/documents/${documentId}/relationships/sections`,
      { "page[size]": 1000 }
    );
    return sections.items
      .map((s) => (s.content ? htmlToText(s.content) : ""))
      .filter(Boolean)
      .join("\n\n");
  } catch {
    return "";
  }
}

/**
 * List every document in an organization (root + folder-nested). Kept as an
 * export for existing callers; the crawl itself lives in itglue/document-crawl.
 */
export async function collectOrganizationDocuments(
  client: ITGlueClient,
  organizationId: number
): Promise<Document[]> {
  const crawl = await crawlDocuments(client, organizationId, { fresh: true });
  return crawl.items;
}

async function buildEntry(
  deps: IndexerDeps,
  documentId: string,
  known?: Partial<Pick<IndexEntry, "title" | "organization_id" | "organization_name" | "url">>
): Promise<IndexEntry> {
  let { title, organization_id, organization_name, url } = known ?? {};
  if (!title || !organization_id) {
    const doc = await deps.client.getOne<Document>(`/documents/${documentId}`);
    title = title ?? doc.name;
    organization_id = organization_id ?? String(doc.organization_id ?? "");
    organization_name = organization_name ?? doc.organization_name ?? organization_id;
    url = url ?? doc.resource_url ?? null;
  }

  const text = await documentPlainText(deps.client, documentId);
  const embedding = await deps.embedder.embed(`${title}\n\n${text}`.slice(0, EMBED_TEXT_LIMIT));

  return {
    document_id: documentId,
    organization_id: organization_id ?? "",
    organization_name: organization_name ?? "unknown",
    title: title ?? documentId,
    text,
    url: url ?? null,
    embedding,
    indexed_at: new Date().toISOString(),
  };
}

/** Re-fetch, re-embed, and upsert a single document. */
export async function refreshDocument(
  deps: IndexerDeps,
  documentId: string,
  known?: Partial<Pick<IndexEntry, "title" | "organization_id" | "organization_name" | "url">>
): Promise<string> {
  const entry = await buildEntry(deps, documentId, known);
  deps.index.upsert(entry);
  deps.index.save();
  return `Document ${documentId} ("${entry.title}") indexed.`;
}

/** Drop a document from the index. */
export function dropDocument(index: VectorIndex, documentId: string): string {
  const removed = index.removeDocument(documentId);
  if (removed) index.save();
  return removed
    ? `Document ${documentId} removed from the index.`
    : `Document ${documentId} was not in the index.`;
}

export interface CrawlSummary {
  indexed: number;
  total: number;
  errors: string[];
}

/** Rebuild the index for one organization. */
export async function reindexOrganization(
  deps: IndexerDeps,
  organizationId: number
): Promise<CrawlSummary> {
  const documents = await collectOrganizationDocuments(deps.client, organizationId);
  if (documents.length === 0) return { indexed: 0, total: 0, errors: [] };

  deps.index.removeOrganization(String(organizationId));

  const errors: string[] = [];
  let indexed = 0;

  for (let i = 0; i < documents.length; i += CRAWL_CHUNK) {
    const chunk = documents.slice(i, i + CRAWL_CHUNK);
    const texts = await Promise.all(chunk.map((doc) => documentPlainText(deps.client, doc.id)));
    const toEmbed = chunk.map((doc, j) =>
      `${doc.name}\n\n${texts[j] ?? ""}`.slice(0, EMBED_TEXT_LIMIT)
    );

    let embeddings: number[][];
    try {
      embeddings = await deps.embedder.embedBatch(toEmbed);
    } catch (err) {
      errors.push(`Embedding documents ${i}–${i + chunk.length - 1}: ${String(err)}`);
      continue;
    }

    chunk.forEach((doc, j) => {
      const embedding = embeddings[j];
      if (!embedding) {
        errors.push(`No embedding returned for document ${doc.id}`);
        return;
      }
      deps.index.upsert({
        document_id: doc.id,
        organization_id: String(organizationId),
        organization_name: doc.organization_name ?? String(organizationId),
        title: doc.name,
        text: texts[j] ?? "",
        url: doc.resource_url ?? null,
        embedding,
        indexed_at: new Date().toISOString(),
      });
      indexed += 1;
    });
  }

  deps.index.save();
  return { indexed, total: documents.length, errors };
}

/** Re-crawl every organization currently present in the index. */
export async function reindexAll(deps: IndexerDeps): Promise<CrawlSummary> {
  const totals: CrawlSummary = { indexed: 0, total: 0, errors: [] };
  for (const orgId of deps.index.organizationIds()) {
    const numeric = Number(orgId);
    if (!Number.isInteger(numeric)) continue;
    try {
      const summary = await reindexOrganization(deps, numeric);
      totals.indexed += summary.indexed;
      totals.total += summary.total;
      totals.errors.push(...summary.errors);
    } catch (err) {
      totals.errors.push(`Organization ${orgId}: ${String(err)}`);
    }
  }
  return totals;
}

type KnownDocumentFields = Partial<
  Pick<IndexEntry, "title" | "organization_id" | "organization_name" | "url">
>;

/** Organization builds started by indexDocumentOrOrganization, keyed by organization id. */
const organizationBuilds = new Map<string, Promise<unknown>>();

/** True while an automatic build for this organization is running. */
export function isOrganizationBuilding(organizationId: string): boolean {
  return organizationBuilds.has(organizationId);
}

export interface DocumentIndexResult {
  /** "document" = one document upserted; "organization" = full organization build started. */
  scope: "document" | "organization";
  message: string;
}

/**
 * Index a created/updated document. If its organization has nothing in the
 * index yet, a single-document entry would make the organization look indexed
 * while hiding the rest of its documents from search — so a full organization
 * build starts in the background instead (once per organization; later events
 * for the same organization wait for it and then refresh their document).
 */
export async function indexDocumentOrOrganization(
  deps: IndexerDeps,
  documentId: string,
  known: KnownDocumentFields = {}
): Promise<DocumentIndexResult> {
  const fields: KnownDocumentFields = { ...known };
  if (!fields.organization_id) {
    const doc = await deps.client.getOne<Document>(`/documents/${documentId}`);
    fields.organization_id = doc.organization_id !== undefined ? String(doc.organization_id) : undefined;
    fields.title = fields.title ?? doc.name;
    fields.organization_name = fields.organization_name ?? doc.organization_name ?? undefined;
    fields.url = fields.url ?? doc.resource_url ?? null;
  }
  const orgId = fields.organization_id;

  const running = orgId ? organizationBuilds.get(orgId) : undefined;
  if (running) {
    // The build may have listed the organization before this document existed,
    // and it replaces the organization's entries when it starts embedding — so
    // refresh the document only after the build finishes.
    running
      .then(() => refreshDocument(deps, documentId, fields))
      .then((message) => console.error(`[index] ${message}`))
      .catch((err) => console.error(`[index] Failed to refresh document ${documentId}: ${String(err)}`));
    return {
      scope: "document",
      message: `Organization ${orgId} is being indexed; document ${documentId} will be refreshed when that finishes.`,
    };
  }

  const numericOrg = Number(orgId);
  if (orgId && Number.isInteger(numericOrg) && numericOrg > 0 && !deps.index.hasOrganization(orgId)) {
    const build = reindexOrganization(deps, numericOrg)
      .then((summary) =>
        console.error(
          `[index] Organization ${orgId} built automatically: ${summary.indexed}/${summary.total} documents` +
            (summary.errors.length ? `, ${summary.errors.length} error(s)` : "")
        )
      )
      .catch((err) => console.error(`[index] Automatic build of organization ${orgId} failed: ${String(err)}`))
      .finally(() => organizationBuilds.delete(orgId));
    organizationBuilds.set(orgId, build);
    return {
      scope: "organization",
      message: `Organization ${orgId} had no indexed documents — full index build started (includes document ${documentId}).`,
    };
  }

  return { scope: "document", message: await refreshDocument(deps, documentId, fields) };
}

/**
 * Fire-and-forget refresh used after successful MCP write operations, so
 * documents edited through this server become searchable immediately.
 */
export function queueDocumentRefresh(
  deps: IndexerDeps | null,
  documentId: string | number,
  action: "upsert" | "remove"
): void {
  if (!deps) return;
  const id = String(documentId);
  if (action === "remove") {
    try {
      console.error(`[index] ${dropDocument(deps.index, id)}`);
    } catch (err) {
      console.error(`[index] Failed to remove document ${id}: ${String(err)}`);
    }
    return;
  }
  indexDocumentOrOrganization(deps, id)
    .then((result) => console.error(`[index] ${result.message}`))
    .catch((err) => console.error(`[index] Failed to refresh document ${id}: ${String(err)}`));
}
