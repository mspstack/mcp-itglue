import { describe, expect, it } from "vitest";
import type { ITGlueClient } from "./client.js";
import { collectOrganizationDocuments, sortDocuments } from "./document-crawl.js";
import type { Document } from "./types.js";

const doc = (id: string, name: string, folder: number | null): Document =>
  ({ id, name, document_folder_id: folder }) as unknown as Document;

/**
 * Mimics IT Glue as of 2026-12: the documents endpoint returns only root docs
 * unless given an EXACT folder id; the [ne]=null operator is ignored.
 */
function fakeClient(opts: { failFolders?: boolean } = {}) {
  const docs = [
    doc("1", "Root runbook", null),
    doc("2", "Veeam decommission", 10),
    doc("3", "Sophos export", 20),
    doc("4", "Nested deep doc", 30),
  ];
  const folders = [{ id: "10" }, { id: "20" }, { id: "30" }];
  const calls: Array<{ path: string; query?: Record<string, string | number> }> = [];
  const client = {
    calls,
    async getAllPages(path: string, query?: Record<string, string | number>) {
      calls.push({ path, query });
      if (path.endsWith("/document_folders")) {
        if (opts.failFolders) throw new Error("boom");
        return { items: folders, scannedAll: true };
      }
      const folderId = query?.["filter[document-folder-id]"];
      const items =
        folderId === undefined
          ? docs.filter((d) => d.document_folder_id === null)
          : docs.filter((d) => String(d.document_folder_id) === String(folderId));
      return { items, scannedAll: true };
    },
  };
  return client as unknown as ITGlueClient & { calls: typeof calls };
}

describe("collectOrganizationDocuments", () => {
  it("finds root and folder-nested documents (including nested folders)", async () => {
    const client = fakeClient();
    const crawl = await collectOrganizationDocuments(client, 1);
    expect(crawl.items.map((d) => d.id).sort()).toEqual(["1", "2", "3", "4"]);
    expect(crawl.scannedAll).toBe(true);
  });

  it("never relies on the ignored [ne]=null operator", async () => {
    const client = fakeClient();
    await collectOrganizationDocuments(client, 2, { fresh: true });
    for (const call of client.calls) {
      expect(Object.keys(call.query ?? {}).some((k) => k.includes("[ne]"))).toBe(false);
    }
  });

  it("de-duplicates documents returned by more than one query", async () => {
    const client = fakeClient();
    const original = client.getAllPages.bind(client);
    (client as unknown as { getAllPages: typeof original }).getAllPages = async (path, query) => {
      const result = await original(path, query);
      if (query?.["filter[document-folder-id]"] === "10") {
        return { ...result, items: [...result.items, doc("1", "Root runbook", null)] as never[] };
      }
      return result;
    };
    const crawl = await collectOrganizationDocuments(client, 3);
    expect(crawl.items.filter((d) => d.id === "1")).toHaveLength(1);
  });

  it("caches per client and org, and bypasses the cache when fresh", async () => {
    const client = fakeClient();
    await collectOrganizationDocuments(client, 4);
    const after = client.calls.length;
    await collectOrganizationDocuments(client, 4);
    expect(client.calls.length).toBe(after);
    await collectOrganizationDocuments(client, 4, { fresh: true });
    expect(client.calls.length).toBeGreaterThan(after);
  });

  it("does not cache failures", async () => {
    const client = fakeClient({ failFolders: true });
    await expect(collectOrganizationDocuments(client, 5)).rejects.toThrow("boom");
    await expect(collectOrganizationDocuments(client, 5)).rejects.toThrow("boom");
    expect(client.calls.filter((c) => c.path.endsWith("/document_folders"))).toHaveLength(2);
  });
});

describe("sortDocuments", () => {
  const docs = [doc("1", "beta", null), doc("2", "Alpha", null), doc("3", "gamma", null)];
  it("sorts ascending and descending, case-insensitively", () => {
    expect(sortDocuments(docs, "name").map((d) => d.name)).toEqual(["Alpha", "beta", "gamma"]);
    expect(sortDocuments(docs, "-name").map((d) => d.name)).toEqual(["gamma", "beta", "Alpha"]);
  });
  it("leaves order alone without a sort", () => {
    expect(sortDocuments(docs)).toBe(docs);
  });
});
