import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ITGlueClient } from "../itglue/client.js";
import type { Embedder } from "./embeddings.js";
import { indexDocumentOrOrganization, isOrganizationBuilding, type IndexerDeps } from "./indexer.js";
import { VectorIndex } from "./store.js";

/** Org 7 has three documents (one root, two in folder 70); org 1 has doc 42. */
function fakeClient() {
  const docs: Record<string, { id: string; name: string; organization_id: number; folder: number | null }> = {
    "42": { id: "42", name: "Existing", organization_id: 1, folder: null },
    "700": { id: "700", name: "Root doc", organization_id: 7, folder: null },
    "701": { id: "701", name: "Folder doc A", organization_id: 7, folder: 70 },
    "702": { id: "702", name: "Folder doc B", organization_id: 7, folder: 70 },
  };
  let releaseCrawl: (() => void) | null = null;
  const client = {
    gate: null as Promise<void> | null,
    holdCrawl() {
      this.gate = new Promise<void>((resolve) => (releaseCrawl = resolve));
    },
    release() {
      releaseCrawl?.();
    },
    async getOne(path: string) {
      const id = path.split("/").pop()!;
      const doc = docs[id]!;
      return { ...doc, organization_name: `Org ${doc.organization_id}` };
    },
    async getAllPages(path: string, query?: Record<string, string | number>) {
      if (this.gate) await this.gate;
      const org = Number(path.split("/")[2]);
      if (path.endsWith("/document_folders")) {
        return { items: org === 7 ? [{ id: "70" }] : [], scannedAll: true };
      }
      const folder = query?.["filter[document-folder-id]"];
      const items = Object.values(docs)
        .filter((d) => d.organization_id === org)
        .filter((d) => (folder === undefined ? d.folder === null : String(d.folder) === String(folder)))
        .map((d) => ({ ...d, organization_name: `Org ${org}` }));
      return { items, scannedAll: true };
    },
    async getMany() {
      return { items: [{ content: "<p>body</p>" }], totalCount: 1, pageNumber: 1, hasMore: false };
    },
  };
  return client;
}

const embedder = {
  model: "test",
  embed: vi.fn(async () => [1, 0]),
  embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, 0])),
} as unknown as Embedder;

async function waitForBuild(orgId: string) {
  for (let i = 0; i < 100 && isOrganizationBuilding(orgId); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("indexDocumentOrOrganization", () => {
  let dir: string;
  let index: VectorIndex;
  let client: ReturnType<typeof fakeClient>;
  let deps: IndexerDeps;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "idx-"));
    index = new VectorIndex(join(dir, "index.json"));
    index.upsert({
      document_id: "42",
      organization_id: "1",
      organization_name: "Org 1",
      title: "Existing",
      text: "",
      url: null,
      embedding: [1, 0],
      indexed_at: "2026-01-01T00:00:00Z",
    });
    client = fakeClient();
    deps = { client: client as unknown as ITGlueClient, embedder, index };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("refreshes just the document when its organization is already indexed", async () => {
    const result = await indexDocumentOrOrganization(deps, "42", { organization_id: "1" });
    expect(result.scope).toBe("document");
    expect(index.count()).toBe(1);
  });

  it("builds the whole organization when it has no index yet", async () => {
    const result = await indexDocumentOrOrganization(deps, "701");
    expect(result.scope).toBe("organization");
    await waitForBuild("7");
    const org7 = index.countsByOrganization()["Org 7 (7)"];
    expect(org7).toBe(3);
  });

  it("starts only one build per organization and refreshes later documents after it", async () => {
    client.holdCrawl();
    const first = await indexDocumentOrOrganization(deps, "700", { organization_id: "7" });
    const second = await indexDocumentOrOrganization(deps, "702", { organization_id: "7" });
    expect(first.scope).toBe("organization");
    expect(second.scope).toBe("document");
    expect(second.message).toMatch(/being indexed/);
    expect(isOrganizationBuilding("7")).toBe(true);
    client.release();
    await waitForBuild("7");
    await new Promise((r) => setTimeout(r, 20));
    expect(index.countsByOrganization()["Org 7 (7)"]).toBe(3);
  });
});
