import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  adminHeaders,
  basicAuthHeaders,
  seedFile,
  seedFolder,
  testUrl
} from "./helpers/seed.js";

describe("/api/sync Cursor Pagination, Tombstones & Sequence Monotonicity", () => {
  it("validates query parameters and returns empty caught-up state on fresh database", async () => {
    const badSeq = await SELF.fetch(testUrl("/api/sync?since_seq=-5"), {
      headers: adminHeaders()
    });
    expect(badSeq.status).toBe(400);

    const badId = await SELF.fetch(testUrl(`/api/sync?since_seq=1&since_id=${"x".repeat(65)}`), {
      headers: adminHeaders()
    });
    expect(badId.status).toBe(400);

    const fresh = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: adminHeaders()
    });
    expect(fresh.status).toBe(200);
    const body = await fresh.json();
    expect(body.entries).toEqual([]);
    expect(body.head_seq).toBe(1);
    expect(body.has_more).toBe(false);
  });

  it("paginates entries sharing an identical sync_seq across small page boundaries without loss or duplication", async () => {
    const srcFolder = await seedFolder(env.DB, { name: "BatchSrc" });
    for (let i = 1; i <= 4; i += 1) {
      await seedFile(env.DB, { parentId: srcFolder.id, name: `item-${i}.txt`, content: `data-${i}` });
    }

    // WebDAV COPY inserts the entire copied folder + 4 files (5 entries) under a single bumped sync_seq!
    const copyRes = await SELF.fetch(testUrl("/dav/BatchSrc"), {
      method: "COPY",
      headers: basicAuthHeaders("drive", "test-admin-token-123456", {
        Destination: testUrl("/dav/BatchClone")
      })
    });
    expect(copyRes.status).toBe(201);

    // Pull everything using limit=2 via (since_seq, since_id) cursor
    const seenIds = [];
    let sinceSeq = 0;
    let sinceId = "";
    let pages = 0;
    while (true) {
      const params = new URLSearchParams({
        since_seq: String(sinceSeq),
        limit: "2"
      });
      if (sinceId) params.set("since_id", sinceId);
      const res = await SELF.fetch(testUrl(`/api/sync?${params}`), {
        headers: adminHeaders()
      });
      expect(res.status).toBe(200);
      const page = await res.json();
      pages += 1;
      for (const entry of page.entries) {
        seenIds.push(entry.id);
      }
      sinceSeq = page.next_seq;
      sinceId = page.next_id;
      if (!page.has_more) {
        expect(sinceId).toBe("");
        expect(sinceSeq).toBe(page.head_seq);
        break;
      }
      expect(pages).toBeLessThan(20);
    }

    // Total entries: 1 srcFolder + 4 src files + 1 cloned folder + 4 cloned files = 10 unique entries
    expect(seenIds).toHaveLength(10);
    expect(new Set(seenIds).size).toBe(10);

    // Follow-up incremental poll at head_seq returns 0 entries
    const caughtUp = await SELF.fetch(testUrl(`/api/sync?since_seq=${sinceSeq}`), {
      headers: adminHeaders()
    });
    const caughtUpBody = await caughtUp.json();
    expect(caughtUpBody.entries).toEqual([]);
    expect(caughtUpBody.has_more).toBe(false);
  });

  it("advances sync_seq on rename, move, tag update, share toggle, and soft-delete tombstone", async () => {
    const folderA = await seedFolder(env.DB, { name: "FolderA" });
    const folderB = await seedFolder(env.DB, { name: "FolderB" });
    const file = await seedFile(env.DB, { parentId: folderA.id, name: "draft.md", content: "# v1" });

    const initSync = await (
      await SELF.fetch(testUrl("/api/sync?since_seq=0"), { headers: adminHeaders() })
    ).json();
    let cursor = initSync.next_seq;

    // Rename + tags + move
    expect(
      (
        await SELF.fetch(testUrl(`/api/entries/${file.id}`), {
          method: "PATCH",
          headers: adminHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ name: "final.md" })
        })
      ).status
    ).toBe(200);

    expect(
      (
        await SELF.fetch(testUrl(`/api/entries/${file.id}`), {
          method: "PATCH",
          headers: adminHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ tags: ["release", "v1"] })
        })
      ).status
    ).toBe(200);

    expect(
      (
        await SELF.fetch(testUrl(`/api/entries/${file.id}`), {
          method: "PATCH",
          headers: adminHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ parent: folderB.id })
        })
      ).status
    ).toBe(200);

    const delta1 = await (
      await SELF.fetch(testUrl(`/api/sync?since_seq=${cursor}`), { headers: adminHeaders() })
    ).json();
    expect(delta1.entries).toHaveLength(1);
    expect(delta1.entries[0]).toMatchObject({
      id: file.id,
      parent_id: folderB.id,
      name: "final.md",
      tags: ["release", "v1"],
      deleted_at: null
    });
    expect(delta1.entries[0].sync_seq).toBeGreaterThan(cursor);
    cursor = delta1.next_seq;

    // Soft-delete emits tombstone with incremented sync_seq
    expect(
      (
        await SELF.fetch(testUrl(`/api/entries/${file.id}`), {
          method: "DELETE",
          headers: adminHeaders()
        })
      ).status
    ).toBe(200);

    const delta2 = await (
      await SELF.fetch(testUrl(`/api/sync?since_seq=${cursor}`), { headers: adminHeaders() })
    ).json();
    expect(delta2.entries).toHaveLength(1);
    expect(delta2.entries[0].id).toBe(file.id);
    expect(delta2.entries[0].deleted_at).not.toBeNull();
    expect(delta2.entries[0].sync_seq).toBeGreaterThan(cursor);
  });

  it("reads sync_meta head_seq and entries delta in a single atomic D1 batch", async () => {
    await seedFile(env.DB, { name: "atomic-sync.txt", content: "snapshot" });

    const origBatch = env.DB.batch.bind(env.DB);
    let batchCount = 0;
    let batchArity = 0;
    env.DB.batch = async (stmts) => {
      batchCount += 1;
      batchArity = stmts.length;
      return origBatch(stmts);
    };
    try {
      const res = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
        headers: adminHeaders()
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.entries).toHaveLength(1);
      expect(body.head_seq).toBeGreaterThanOrEqual(body.entries[0].sync_seq);
    } finally {
      env.DB.batch = origBatch;
    }
    expect(batchCount).toBe(1);
    expect(batchArity).toBe(2);
  });

  // Known Audit Defect [02-audit §1.2]: Initial full sync (`since_seq = 0`) does not filter out
  // historical tombstones (`deleted_at IS NULL`), forcing newly paired clients to pull all dead rows forever.
  it.fails("excludes historical soft-deleted tombstones during initial full sync (since_seq=0)", async () => {
    const alive = await seedFile(env.DB, { name: "alive.txt", content: "keep" });
    const doomed = await seedFile(env.DB, { name: "doomed.txt", content: "gone" });

    const delRes = await SELF.fetch(testUrl(`/api/entries/${doomed.id}`), {
      method: "DELETE",
      headers: adminHeaders()
    });
    expect(delRes.status).toBe(200);

    const fullSyncRes = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: adminHeaders()
    });
    expect(fullSyncRes.status).toBe(200);
    const body = await fullSyncRes.json();
    expect(body.entries.map((e) => e.id)).toEqual([alive.id]);
  });
});
