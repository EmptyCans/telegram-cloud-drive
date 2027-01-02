import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  classifyAudioCandidates,
  createAudioPlaylistController,
  sortTracksNaturallyByPath
} from "../../web/public/js/media/media-playlist.js";
import { adminHeaders, seedFile, seedFolder, testUrl } from "./helpers/seed.js";

function makeDeterministicRng(seed = 123456789) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function mockAudio(n, extra = {}) {
  const pad = String(n).padStart(3, "0");
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    parent_id: extra.parent_id ?? "folder-root",
    kind: "file",
    name: extra.name ?? `track-${pad}.flac`,
    mime: extra.mime ?? "audio/flac",
    size: extra.size ?? 1024 * (n + 1),
    storage_mode: extra.storage_mode ?? "direct",
    sync_seq: extra.sync_seq ?? n,
    created_at: extra.created_at ?? `2026-12-31T00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}Z`,
    tags: extra.tags ?? []
  };
}

describe("Audio Playlist State Machine, Sliding-Window Pagination & Worker Compact Listing", () => {
  it("supports limit=1..200 and read-only compact=1 with headSeq on Worker /api/entries and /api/inbox/:code", async () => {
    const musicRoot = await seedFolder(env.DB, {
      name: "SharedMusic",
      shareCode: "MusicBox1234"
    });
    const cd1 = await seedFolder(env.DB, {
      parentId: musicRoot.id,
      name: "CD1"
    });

    for (let i = 1; i <= 65; i += 1) {
      await seedFile(env.DB, {
        parentId: i <= 30 ? musicRoot.id : cd1.id,
        name: `song-${String(i).padStart(2, "0")}.mp3`,
        mime: "audio/mpeg",
        content: `mp3-${i}`
      });
    }
    await seedFile(env.DB, {
      parentId: musicRoot.id,
      name: "cover.jpg",
      mime: "image/jpeg",
      content: "jpg"
    });

    // 1. Admin compact recursive audio query fetches all 65 tracks in a single limit=120 call with headSeq
    const adminRes = await SELF.fetch(
      testUrl(`/api/entries?parent=${musicRoot.id}&type=audio&recursive=1&sort=name-asc&compact=1&limit=120`),
      { headers: adminHeaders() }
    );
    expect(adminRes.status).toBe(200);
    const adminBody = await adminRes.json();
    expect(adminBody.entries).toHaveLength(65);
    expect(adminBody.hasMore).toBe(false);
    expect(adminBody.headSeq).toBeGreaterThan(1);
    expect(adminBody.entries[0].name).toBe("song-01.mp3");
    expect(adminBody.entries[64].name).toBe("song-65.mp3");
    // Compact mode intentionally omits folder_file_code / referer_allowlist overhead
    expect(adminBody.entries[0].folder_file_code).toBeUndefined();

    // 2. Public shared folder recursive audio query with limit=100 includes parent_id & folder_file_code
    const inboxRes = await SELF.fetch(
      testUrl("/api/inbox/MusicBox1234?type=audio&recursive=1&sort=name-asc&limit=100&tree=0")
    );
    expect(inboxRes.status).toBe(200);
    const inboxBody = await inboxRes.json();
    expect(inboxBody.entries).toHaveLength(65);
    expect(inboxBody.hasMore).toBe(false);
    expect(inboxBody.entries.some((e) => e.parent_id === cd1.id)).toBe(true);
    expect(inboxBody.entries.every((e) => typeof e.folder_file_code === "string" && e.folder_file_code.length > 0)).toBe(true);
  });

  it("protects custom queues by inserting clicked external tracks as interludes instead of wiping the queue", async () => {
    const t1 = mockAudio(1, { name: "a.mp3" });
    const t2 = mockAudio(2, { name: "b.mp3" });
    const t3 = mockAudio(3, { name: "c.mp3" });
    const outsideMemo = mockAudio(99, { parent_id: "other-dir", name: "voice-memo.wav", mime: "audio/wav" });

    const playlist = createAudioPlaylistController();

    // Start in default context mode
    playlist.openFromView(t1, [t1, t2]);
    expect(playlist.getState().mode).toBe("context");
    expect(playlist.getState().tracks.map((t) => t.id)).toEqual([t1.id, t2.id]);

    // Explicitly enqueue t3 -> upgrades to protected "custom" mode
    const enq = playlist.enqueue([t3]);
    expect(enq.addedCount).toBe(1);
    expect(playlist.getState().mode).toBe("custom");
    expect(playlist.getState().tracks.map((t) => t.id)).toEqual([t1.id, t2.id, t3.id]);

    // Now user browses another directory and clicks outsideMemo to audition it:
    // Queue MUST NOT be overwritten; outsideMemo is inserted right after t1 and becomes active!
    const audition = playlist.openFromView(outsideMemo, [outsideMemo, mockAudio(100)]);
    expect(audition.protectedQueue).toBe(true);
    expect(audition.inserted).toBe(true);
    expect(playlist.getState().currentId).toBe(outsideMemo.id);
    expect(playlist.getState().tracks.map((t) => t.id)).toEqual([t1.id, outsideMemo.id, t2.id, t3.id]);

    // When outsideMemo finishes, Next seamlessly resumes t2 -> t3 from the original curated queue!
    const nextAfterMemo = await playlist.resolveNextTrack({ trigger: "ended" });
    expect(nextAfterMemo.track.id).toBe(t2.id);
  });

  it("lazy-loads bidirectional sliding windows from a middle page, deduplicates on offset drift, and wraps full loop from offset 0", async () => {
    // Build a 32-track virtual directory (pageSize = 10 -> pages 0..9, 10..19, 20..29, 30..31)
    let serverDb = Array.from({ length: 32 }, (_, i) => mockAudio(i));
    const fetchCalls = [];

    const playlist = createAudioPlaylistController({
      pageSize: 10,
      bulkPageSize: 15,
      tailPrefetchThreshold: 2,
      headPrefetchThreshold: 1,
      driftOverlap: 3,
      fetchContextPage: async ({ offset, limit }) => {
        fetchCalls.push({ offset, limit });
        const slice = serverDb.slice(offset, offset + limit);
        return {
          entries: slice,
          hasMore: offset + limit < serverDb.length,
          headSeq: 10
        };
      }
    });

    // Start playback on Page 2 (offset = 10, items 10..19), clicking track #14 (index 4 in window -> no boundary fetch yet!)
    const page2 = serverDb.slice(10, 20);
    playlist.openFromView(serverDb[14], page2, {
      scope: "admin",
      parentId: "folder-root",
      sort: "name-asc",
      pageOffset: 10,
      rawPageCount: 10,
      hasMore: true,
      headSeq: 10
    });
    expect(fetchCalls).toHaveLength(0);
    expect(playlist.getState().totalLoaded).toBe(10);

    // Jump backward to track #11 (index 1 <= headPrefetchThreshold 1) -> auto-prepends Page 1 (0..9)!
    playlist.selectTrack(serverDb[11].id);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchCalls[0]).toEqual({ offset: 0, limit: 10 });
    expect(playlist.getState().headOffset).toBe(0);
    expect(playlist.getState().totalLoaded).toBe(20);
    // Anchor currentId remained track #11 without shifting playback!
    expect(playlist.getState().currentId).toBe(serverDb[11].id);

    // Simulate user deleting 2 songs (#12 and #13) before tail fetch happens (shifts serverDb indices by -2!)
    const deletedIds = [serverDb[12].id, serverDb[13].id];
    serverDb = serverDb.filter((item) => !deletedIds.includes(item.id)); // now 30 items total
    playlist.syncEntriesRemoved({ entryIds: deletedIds });
    expect(playlist.getState().totalLoaded).toBe(18);

    // Jump near tail (track #18) -> triggers drifted tail fetch with overlap step-back and ID deduplication!
    playlist.selectTrack(mockAudio(18).id);
    await new Promise((r) => setTimeout(r, 10));
    // All remaining tracks up to #31 are loaded without skipping #20/#21 and with zero duplicates!
    while (playlist.getState().hasMoreTail) {
      await playlist.fetchMoreTail();
    }
    expect(playlist.getState().totalLoaded).toBe(30);
    const loadedIds = playlist.getState().tracks.map((t) => t.id);
    expect(new Set(loadedIds).size).toBe(30);
    expect(loadedIds[0]).toBe(mockAudio(0).id);
    expect(loadedIds[29]).toBe(mockAudio(31).id);

    // At the final track (#31) in loop mode, ending wraps cleanly back to track #0!
    playlist.selectTrack(mockAudio(31).id);
    const wrapped = await playlist.resolveNextTrack({ trigger: "ended" });
    expect(wrapped.wrapped).toBe(true);
    expect(wrapped.track.id).toBe(mockAudio(0).id);
  });

  it("indexes remaining pages on demand when Shuffle is enabled, supports deterministic Prev backtracking, and guards >threshold folders", async () => {
    const serverDb = Array.from({ length: 25 }, (_, i) => mockAudio(i));
    let confirmPromptedAt = 0;

    const playlist = createAudioPlaylistController({
      pageSize: 5,
      bulkPageSize: 10,
      largeFolderThreshold: 15,
      rng: makeDeterministicRng(42),
      onLargeFolderConfirm: async ({ loadedCount }) => {
        confirmPromptedAt = loadedCount;
        return true; // confirm loading all 25
      },
      fetchContextPage: async ({ offset, limit }) => ({
        entries: serverDb.slice(offset, offset + limit),
        hasMore: offset + limit < serverDb.length,
        headSeq: 1
      })
    });

    // Open with only first 5 items loaded
    playlist.openFromView(serverDb[2], serverDb.slice(0, 5), {
      scope: "admin",
      parentId: "folder-root",
      pageOffset: 0,
      rawPageCount: 5,
      hasMore: true
    });
    expect(playlist.getState().totalLoaded).toBe(5);

    // Switching to Shuffle keeps serverDb[2] at position 0 and indexes all 25 items in background
    playlist.setPlayOrder("shuffle");
    await new Promise((r) => setTimeout(r, 25));

    expect(confirmPromptedAt).toBe(15);
    expect(playlist.getState().totalLoaded).toBe(25);
    expect(playlist.getState().currentId).toBe(serverDb[2].id);

    // Step forward twice in Shuffle, then press Prev twice -> deterministically backtracks exact history!
    const step1 = (await playlist.resolveNextTrack({ trigger: "user" })).track.id;
    const step2 = (await playlist.resolveNextTrack({ trigger: "user" })).track.id;
    expect(step1).not.toBe(serverDb[2].id);
    expect(step2).not.toBe(step1);

    const back1 = (await playlist.resolvePrevTrack()).track.id;
    const back0 = (await playlist.resolvePrevTrack()).track.id;
    expect(back1).toBe(step1);
    expect(back0).toBe(serverDb[2].id);
  });

  it("sorts multi-level nested album subfolders naturally and filters client-only large files in pure web mode", () => {
    const folderMap = new Map([
      ["root-jay", { id: "root-jay", parent_id: null, name: "周杰伦" }],
      ["disc-10", { id: "disc-10", parent_id: "root-jay", name: "CD10" }],
      ["disc-2", { id: "disc-2", parent_id: "root-jay", name: "CD2" }],
      ["disc-1", { id: "disc-1", parent_id: "root-jay", name: "CD1" }]
    ]);

    const mixed = [
      { id: "f1", parent_id: "disc-10", kind: "file", name: "2.flac", mime: "audio/flac", storage_mode: "direct" },
      { id: "f2", parent_id: "disc-2", kind: "file", name: "10.flac", mime: "audio/flac", storage_mode: "direct" },
      { id: "f3", parent_id: "disc-2", kind: "file", name: "2.flac", mime: "audio/flac", storage_mode: "direct" },
      { id: "f4", parent_id: "disc-1", kind: "file", name: "1.flac", mime: "audio/flac", storage_mode: "direct" },
      { id: "f0", parent_id: "root-jay", kind: "file", name: "00-intro.flac", mime: "audio/flac", storage_mode: "direct" },
      { id: "big", parent_id: "disc-1", kind: "file", name: "hi-res.wav", mime: "audio/wav", size: 80 * 1024 * 1024, storage_mode: "mtproto" },
      { id: "pic", parent_id: "root-jay", kind: "file", name: "cover.png", mime: "image/png", storage_mode: "direct" }
    ];

    const webClassified = classifyAudioCandidates(mixed, { isLocalMode: false });
    expect(webClassified.playable).toHaveLength(5);
    expect(webClassified.skippedClientOnly).toBe(1);
    expect(webClassified.skippedNonAudio).toBe(1);

    const sorted = sortTracksNaturallyByPath(webClassified.playable, {
      rootFolderId: "root-jay",
      folderMap
    });
    expect(sorted.map((t) => `${t.parent_id}/${t.name}`)).toEqual([
      "root-jay/00-intro.flac",
      "disc-1/1.flac",
      "disc-2/2.flac",
      "disc-2/10.flac",
      "disc-10/2.flac"
    ]);
  });

  it("handles live rename, active-track deletion, deferred move eviction, upload insertion, 3-strike circuit breaker, and storage hydration", async () => {
    const a = mockAudio(1, { name: "02-beta.mp3" });
    const b = mockAudio(2, { name: "04-delta.mp3" });
    const c = mockAudio(3, { name: "06-zeta.mp3" });

    const playlist = createAudioPlaylistController({
      maxConsecutiveFailures: 3,
      resolveFolderLabel: (pid) => (pid === "archive" ? "/归档" : "/音乐")
    });

    playlist.openFromView(a, [a, b, c], {
      scope: "admin",
      parentId: "folder-root",
      sort: "name-asc",
      pageOffset: 0,
      rawPageCount: 3,
      hasMore: false
    });

    // 1. Live rename of active track updates name without changing currentId
    const ren = playlist.syncEntriesUpdated([{ id: a.id, name: "02-beta-remastered.mp3" }]);
    expect(ren.currentUpdated).toBe(true);
    expect(playlist.getState().currentTrack.name).toBe("02-beta-remastered.mp3");

    // 2. Upload new track into current folder with name-asc sort -> slots cleanly between b and c!
    const uploaded = mockAudio(9, { name: "05-epsilon.mp3" });
    playlist.syncEntriesAdded([uploaded]);
    expect(playlist.getState().tracks.map((t) => t.name)).toEqual([
      "02-beta-remastered.mp3",
      "04-delta.mp3",
      "05-epsilon.mp3",
      "06-zeta.mp3"
    ]);
    expect(playlist.getState().currentId).toBe(a.id);

    // 3. Move currently playing track `a` out of folder-root -> stays alive until track finishes, then evicts!
    playlist.syncEntriesMoved({ entries: [a], targetParentId: "archive" });
    expect(playlist.getState().currentId).toBe(a.id);
    const afterMoveNext = await playlist.resolveNextTrack({ trigger: "ended" });
    expect(afterMoveNext.track.id).toBe(b.id);
    expect(playlist.getState().tracks.some((t) => t.id === a.id)).toBe(false);

    // 4. Delete currently playing track `b` -> immediately flags currentRemoved and advances to `uploaded`!
    const delRes = playlist.syncEntriesRemoved({ entryIds: [b.id] });
    expect(delRes.currentRemoved).toBe(true);
    expect(delRes.nextTrack.id).toBe(uploaded.id);

    // 5. Serialize & hydrate round-trip
    const snapshot = playlist.serializeForStorage();
    const restored = createAudioPlaylistController();
    expect(restored.hydrateFromStorage(snapshot)).toBe(true);
    expect(restored.getState().currentId).toBe(uploaded.id);
    expect(restored.getState().tracks).toHaveLength(2);

    // 6. Consecutive failure circuit breaker stops after 3 failures
    const f1 = await playlist.recordPlaybackFailure(uploaded.id);
    expect(f1.circuitBroken).toBe(false);
    expect(f1.nextTrack.id).toBe(c.id);
    const f2 = await playlist.recordPlaybackFailure(c.id);
    expect(f2.circuitBroken).toBe(false);
    const f3 = await playlist.recordPlaybackFailure();
    expect(f3.circuitBroken).toBe(true);
  });

  it("aligns queryAudioOnly tailOffset to audio count on mixed-media Page 1 without skipping tracks on Page 2", async () => {
    const mixedDb = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `img-${i}`,
        parent_id: "folder-mixed",
        kind: "file",
        name: `photo-${i}.jpg`,
        mime: "image/jpeg"
      })),
      ...Array.from({ length: 12 }, (_, i) => mockAudio(i + 1, { parent_id: "folder-mixed" }))
    ];
    const audioOnlyDb = mixedDb.filter((e) => e.mime.startsWith("audio/"));
    const queries = [];

    const playlist = createAudioPlaylistController({
      pageSize: 10,
      tailPrefetchThreshold: 1,
      fetchContextPage: async ({ source, offset, limit }) => {
        queries.push({ queryAudioOnly: source.queryAudioOnly, offset, limit });
        const pool = source.queryAudioOnly ? audioOnlyDb : mixedDb;
        return {
          entries: pool.slice(offset, offset + limit),
          hasMore: offset + limit < pool.length
        };
      }
    });

    // Page 1 (pageOffset: 0, fileType: "") contains 8 images + first 2 audio tracks (rawPageCount = 10, hasMore = true)
    const page1Mixed = mixedDb.slice(0, 10);
    playlist.openFromView(audioOnlyDb[0], page1Mixed, {
      scope: "admin",
      parentId: "folder-mixed",
      fileType: "",
      pageOffset: 0,
      rawPageCount: 10,
      hasMore: true
    });

    await new Promise((r) => setTimeout(r, 15));
    // Must query queryAudioOnly=true starting at offset=2 (NOT offset=10!), loading all 12 audio tracks seamlessly!
    expect(queries[0]).toEqual({ queryAudioOnly: true, offset: 2, limit: 10 });
    expect(playlist.getState().totalLoaded).toBe(12);
    expect(playlist.getState().tracks.map((t) => t.id)).toEqual(audioOnlyDb.map((t) => t.id));
  });

  it("preserves active queue on empty-folder replace, reconciles folder rename/move labels, and syncs headSeq watermark deltas", async () => {
    // 1. Standard non-compact Worker /api/entries also returns headSeq watermark
    const nonCompactRes = await SELF.fetch(testUrl("/api/entries"), { headers: adminHeaders() });
    expect(nonCompactRes.status).toBe(200);
    const nonCompactJson = await nonCompactRes.json();
    expect(nonCompactJson.headSeq).toBeGreaterThanOrEqual(1);

    let folderLabelMap = { "cd-1": "/音乐/旧光盘", "archive": "/归档" };
    let remotePool = [
      mockAudio(1, { parent_id: "cd-1", name: "01-intro.mp3" }),
      mockAudio(2, { parent_id: "cd-1", name: "02-main.mp3" })
    ];

    const playlist = createAudioPlaylistController({
      resolveFolderLabel: (pid) => folderLabelMap[pid] || "/",
      isFolderInScope: (pid, root) => pid === root || (root === "music" && pid === "cd-1"),
      fetchContextPage: async ({ offset, limit }) => ({
        entries: remotePool.slice(offset, offset + limit),
        hasMore: offset + limit < remotePool.length,
        headSeq: 20
      })
    });

    playlist.openFromView(remotePool[0], remotePool, {
      scope: "admin",
      parentId: "music",
      recursive: true,
      sort: "name-asc",
      pageOffset: 0,
      rawPageCount: 2,
      hasMore: false,
      headSeq: 10
    });
    expect(playlist.getState().tracks[0].folderLabel).toBe("/音乐/旧光盘");

    // 2. Folder rename refreshes folderLabel across loaded tracks without disrupting currentId
    folderLabelMap = { "cd-1": "/音乐/范特西 CD1", "archive": "/归档" };
    const labelRes = playlist.reconcileScopeAndFolderLabels();
    expect(labelRes.updatedCount).toBe(2);
    expect(playlist.getState().tracks[0].folderLabel).toBe("/音乐/范特西 CD1");

    // 3. Remote sync watermark advances (headSeq: 10 -> 20): track 1 deleted remotely, track 2 renamed, track 3 added!
    remotePool = [
      mockAudio(2, { parent_id: "cd-1", name: "02-main-remaster.mp3" }),
      mockAudio(3, { parent_id: "cd-1", name: "03-outro.mp3" })
    ];
    const wmRes = await playlist.reconcileContextWatermark(20);
    expect(wmRes.changed).toBe(true);
    expect(wmRes.currentRemoved).toBe(true);
    expect(wmRes.nextTrack.id).toBe(remotePool[0].id);
    expect(playlist.getState().tracks.map((t) => t.name)).toEqual([
      "02-main-remaster.mp3",
      "03-outro.mp3"
    ]);

    // 4. Attempting `replace: true` enqueue with 0 playable audio entries MUST NOT wipe the active playlist!
    const emptyReplace = playlist.enqueue(
      [{ id: "img-only", kind: "file", name: "cover.jpg", mime: "image/jpeg" }],
      { replace: true }
    );
    expect(emptyReplace.addedCount).toBe(0);
    expect(playlist.getState().totalLoaded).toBe(2);
    expect(playlist.getState().currentId).toBe(remotePool[0].id);
  });
});
