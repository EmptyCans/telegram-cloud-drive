import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  TEST_ADMIN_TOKEN,
  TINY_PNG_BYTES,
  basicAuthHeaders,
  createApiToken,
  readResponseText,
  seedFile,
  seedFolder,
  testUrl
} from "./helpers/seed.js";
import { telegramMock } from "./helpers/telegram-mock.js";

const davAdmin = (extra = {}) => basicAuthHeaders("drive", TEST_ADMIN_TOKEN, extra);

describe("WebDAV Protocol Compliance, Tree Guards & Concurrency", () => {
  it("supports OPTIONS, MKCOL, PUT, PROPFIND Depth 0/1/infinity, GET/HEAD (including 0-byte), LOCK/UNLOCK, and DELETE", async () => {
    const optRes = await SELF.fetch(testUrl("/dav"), { method: "OPTIONS" });
    expect(optRes.status).toBe(200);
    expect(optRes.headers.get("DAV")).toBe("1, 2");

    const unauthRes = await SELF.fetch(testUrl("/dav"), { method: "PROPFIND" });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("WWW-Authenticate")).toContain("Basic");

    // MKCOL
    expect(
      (await SELF.fetch(testUrl("/dav/Projects"), { method: "MKCOL", headers: davAdmin() })).status
    ).toBe(201);

    // Duplicate MKCOL returns 405
    expect(
      (await SELF.fetch(testUrl("/dav/Projects"), { method: "MKCOL", headers: davAdmin() })).status
    ).toBe(405);

    // PUT normal file and 0-byte file
    const putRes = await SELF.fetch(testUrl("/dav/Projects/notes.txt"), {
      method: "PUT",
      headers: davAdmin({ "Content-Type": "text/plain" }),
      body: "WebDAV content"
    });
    expect(putRes.status).toBe(201);

    const putIfNoneFail = await SELF.fetch(testUrl("/dav/Projects/notes.txt"), {
      method: "PUT",
      headers: davAdmin({ "If-None-Match": "*" }),
      body: "should fail"
    });
    expect(putIfNoneFail.status).toBe(412);

    const putZero = await SELF.fetch(testUrl("/dav/Projects/empty.txt"), {
      method: "PUT",
      headers: davAdmin(),
      body: ""
    });
    expect(putZero.status).toBe(201);

    const getZero = await SELF.fetch(testUrl("/dav/Projects/empty.txt"), {
      headers: davAdmin()
    });
    expect(getZero.status).toBe(200);
    expect(getZero.headers.get("Content-Length")).toBe("0");
    expect(await readResponseText(getZero)).toBe("");

    // Depth: infinity rejected with 403 XML error, Depth: 1 lists children
    const infRes = await SELF.fetch(testUrl("/dav/Projects"), {
      method: "PROPFIND",
      headers: davAdmin({ Depth: "infinity" })
    });
    expect(infRes.status).toBe(403);

    const depth1Res = await SELF.fetch(testUrl("/dav/Projects"), {
      method: "PROPFIND",
      headers: davAdmin({ Depth: "1" })
    });
    expect(depth1Res.status).toBe(207);
    const xml = await depth1Res.text();
    expect(xml).toContain("/dav/Projects/");
    expect(xml).toContain("notes.txt");
    expect(xml).toContain("empty.txt");

    // LOCK & UNLOCK
    const lockRes = await SELF.fetch(testUrl("/dav/Projects/notes.txt"), {
      method: "LOCK",
      headers: davAdmin()
    });
    expect(lockRes.status).toBe(200);
    const lockToken = lockRes.headers.get("Lock-Token");
    expect(lockToken).toContain("opaquelocktoken:");

    const unlockRes = await SELF.fetch(testUrl("/dav/Projects/notes.txt"), {
      method: "UNLOCK",
      headers: davAdmin({ "Lock-Token": lockToken })
    });
    expect(unlockRes.status).toBe(204);

    // DELETE
    const delRes = await SELF.fetch(testUrl("/dav/Projects/notes.txt"), {
      method: "DELETE",
      headers: davAdmin()
    });
    expect(delRes.status).toBe(204);
  });

  it("blocks OS junk files and enforces MOVE cycle protection, Overwrite: F, and COPY image-host code assignment", async () => {
    for (const junk of ["/dav/.DS_Store", "/dav/Thumbs.db", "/dav/._resource", "/dav/~$temp.docx"]) {
      const res = await SELF.fetch(testUrl(junk), {
        method: "PUT",
        headers: davAdmin(),
        body: "junk"
      });
      expect(res.status).toBe(403);
    }
    expect(telegramMock.sentMessages).toHaveLength(0);

    const parent = await seedFolder(env.DB, { name: "Parent" });
    await seedFolder(env.DB, { parentId: parent.id, name: "Child" });

    // MOVE folder into its own descendant -> 409
    const cycleMove = await SELF.fetch(testUrl("/dav/Parent"), {
      method: "MOVE",
      headers: davAdmin({ Destination: testUrl("/dav/Parent/Child/Sub") })
    });
    expect(cycleMove.status).toBe(409);

    // Overwrite: F against existing target -> 412
    await seedFile(env.DB, { name: "a.txt", content: "A" });
    await seedFile(env.DB, { name: "b.txt", content: "B" });
    const noOverwrite = await SELF.fetch(testUrl("/dav/a.txt"), {
      method: "MOVE",
      headers: davAdmin({ Destination: testUrl("/dav/b.txt"), Overwrite: "F" })
    });
    expect(noOverwrite.status).toBe(412);

    // COPY PNG into an image_host folder automatically assigns image_code
    await seedFolder(env.DB, { name: "Gallery", imageHost: true });
    await seedFile(env.DB, { name: "logo.png", mime: "image/png", content: TINY_PNG_BYTES });
    const copyImg = await SELF.fetch(testUrl("/dav/logo.png"), {
      method: "COPY",
      headers: davAdmin({ Destination: testUrl("/dav/Gallery/logo-hosted.png") })
    });
    expect(copyImg.status).toBe(201);

    const copiedRow = await env.DB.prepare(
      "SELECT image_code FROM entries WHERE name = 'logo-hosted.png' AND deleted_at IS NULL"
    ).first();
    expect(copiedRow.image_code).toMatch(/^[A-Za-z0-9_-]{12}$/);

    // WebDAV PUT/MOVE/COPY of non-media files into an image_host folder must be rejected, while audio/video succeeds
    const putTxtInGallery = await SELF.fetch(testUrl("/dav/Gallery/readme.txt"), {
      method: "PUT",
      headers: davAdmin({ "Content-Type": "text/plain" }),
      body: "not media"
    });
    expect(putTxtInGallery.status).toBe(400);

    const copyTxtInGallery = await SELF.fetch(testUrl("/dav/a.txt"), {
      method: "COPY",
      headers: davAdmin({ Destination: testUrl("/dav/Gallery/a.txt") })
    });
    expect(copyTxtInGallery.status).toBe(409);

    const moveTxtInGallery = await SELF.fetch(testUrl("/dav/a.txt"), {
      method: "MOVE",
      headers: davAdmin({ Destination: testUrl("/dav/Gallery/a.txt") })
    });
    expect(moveTxtInGallery.status).toBe(409);

    const wavBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
      0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20
    ]);
    const putWavInGallery = await SELF.fetch(testUrl("/dav/Gallery/chime.wav"), {
      method: "PUT",
      headers: davAdmin({ "Content-Type": "audio/wav" }),
      body: wavBytes
    });
    expect(putWavInGallery.status).toBe(201);
    const wavRow = await env.DB.prepare(
      "SELECT mime, image_code FROM entries WHERE name = 'chime.wav' AND deleted_at IS NULL"
    ).first();
    expect(wavRow.mime).toBe("audio/wav");
    expect(wavRow.image_code).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  it("returns identical ETag between PROPFIND and HEAD/GET for media files and `!` filenames", async () => {
    await seedFile(env.DB, {
      name: "clip!1.mp4",
      mime: "video/mp4",
      content: "fake-mp4-bytes"
    });

    const propRes = await SELF.fetch(testUrl("/dav/clip%211.mp4"), {
      method: "PROPFIND",
      headers: davAdmin({ Depth: "0" })
    });
    expect(propRes.status).toBe(207);
    const propXml = await propRes.text();
    const propEtag = propXml.match(/<D:getetag>([^<]+)<\/D:getetag>/)?.[1]?.replace(/&quot;/g, '"');

    const headRes = await SELF.fetch(testUrl("/dav/clip%211.mp4"), {
      method: "HEAD",
      headers: davAdmin()
    });
    expect(headRes.status).toBe(200);
    const headEtag = headRes.headers.get("ETag");

    expect(propEtag).toBe(headEtag);
  });

  it("restores the overwritten original file when WebDAV PUT hits a concurrent daily quota limit (429)", async () => {
    await seedFile(env.DB, {
      name: "important.txt",
      content: "original-must-survive"
    });

    const { token, record } = await createApiToken({
      name: "Concurrent Quota Token",
      scope: "none",
      webdav_access: "readwrite",
      daily_max_bytes: 2048
    });

    // Stream body so auth.tokenRow is loaded before concurrent quota consumption finishes
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();

    const putOverwritePromise = SELF.fetch(testUrl("/dav/important.txt"), {
      method: "PUT",
      headers: basicAuthHeaders("drive", token),
      body: readable,
      duplex: "half"
    });

    // Yield briefly so WebDAV handler passes auth & precheck with daily_bytes = 0, then exhaust quota in DB
    await new Promise((r) => setTimeout(r, 25));
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      "UPDATE api_tokens SET daily_date = ?1, daily_upload_count = 1, daily_bytes = 1800 WHERE id = ?2"
    )
      .bind(today, record.id)
      .run();

    await writer.write(new TextEncoder().encode("x".repeat(600)));
    await writer.close();

    const putRes = await putOverwritePromise;
    expect(putRes.status).toBe(429);

    // Original file must still exist and remain downloadable
    const getOrig = await SELF.fetch(testUrl("/dav/important.txt"), {
      headers: davAdmin()
    });
    expect(getOrig.status).toBe(200);
    expect(await readResponseText(getOrig)).toBe("original-must-survive");
  });

  it("preserves original file when WebDAV PUT overwrite hits a concurrent folder conflict right before batch", async () => {
    const existing = await seedFile(env.DB, {
      name: "race-put.txt",
      content: "keep-me-safe"
    });

    const origBatch = env.DB.batch.bind(env.DB);
    let injected = false;
    env.DB.batch = async (stmts) => {
      if (!injected && stmts.length === 3) {
        injected = true;
        await env.DB.prepare(
          "INSERT INTO entries (id, parent_id, kind, name, sync_seq) VALUES (?1, NULL, 'folder', 'race-put.txt', 88)"
        )
          .bind(crypto.randomUUID())
          .run();
      }
      return origBatch(stmts);
    };
    try {
      const res = await SELF.fetch(testUrl("/dav/race-put.txt"), {
        method: "PUT",
        headers: davAdmin(),
        body: "overwrite-attempt"
      });
      expect(res.status).toBe(409);
    } finally {
      env.DB.batch = origBatch;
    }

    const rowAfter = await env.DB.prepare("SELECT deleted_at FROM entries WHERE id = ?1")
      .bind(existing.id)
      .first();
    expect(rowAfter.deleted_at).toBeNull();
  });

  it("rejects WebDAV COPY Depth: 0 when source folder referer_allowlist widens destination parent allowlist", async () => {
    await seedFolder(env.DB, {
      name: "StrictParent",
      imageHost: true,
      refererAllowlist: ["allowed.example.com"]
    });
    await seedFolder(env.DB, {
      name: "WiderFolder",
      imageHost: true,
      refererAllowlist: ["untrusted.org"]
    });

    const copyRes = await SELF.fetch(testUrl("/dav/WiderFolder"), {
      method: "COPY",
      headers: davAdmin({
        Destination: testUrl("/dav/StrictParent/CopiedWider"),
        Depth: "0"
      })
    });
    expect(copyRes.status).toBe(409);
  });

  it("copies deep 55-subfolder hierarchies in a single recursive CTE query without exceeding D1 query limits", async () => {
    const root = await seedFolder(env.DB, { name: "DeepSource" });
    let curParent = root.id;
    for (let i = 1; i <= 55; i += 1) {
      const sub = await seedFolder(env.DB, {
        parentId: curParent,
        name: `sub-${String(i).padStart(2, "0")}`
      });
      if (i % 5 === 0) curParent = sub.id;
    }
    await seedFile(env.DB, { parentId: curParent, name: "leaf.txt", content: "deep-leaf" });

    let selectQueries = 0;
    const origPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      if (/^\s*(WITH|SELECT)\b/i.test(sql)) selectQueries += 1;
      return origPrepare(sql);
    };
    try {
      const copyRes = await SELF.fetch(testUrl("/dav/DeepSource"), {
        method: "COPY",
        headers: davAdmin({ Destination: testUrl("/dav/DeepCopy") })
      });
      expect(copyRes.status).toBe(201);
    } finally {
      env.DB.prepare = origPrepare;
    }
    // Auth + source/dest resolution + single recursive CTE must stay well under 15 SELECT queries (vs 60+ previously)
    expect(selectQueries).toBeLessThan(15);

    const copiedCount = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM entries WHERE deleted_at IS NULL"
    ).first();
    // 1 root + 55 subfolders + 1 leaf = 57 source * 2 = 114 active entries
    expect(copiedCount.cnt).toBe(114);
  });

  it("preserves existing destination on failed WebDAV MOVE/COPY and updates token last_used_at on PROPFIND", async () => {
    const src = await seedFile(env.DB, { name: "move-src.txt", content: "source-data" });
    const dst = await seedFile(env.DB, { name: "move-dst.txt", content: "keep-me-on-failure" });

    // Simulate a D1 batch failure during MOVE overwrite -> destination must remain intact
    const origBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async (stmts) => {
      const sqls = stmts.map((s) => String(s?.statement ?? s?.sql ?? ""));
      if (sqls.some((s) => s.includes("parent_id = ?1") || s.includes("deleted_at ="))) {
        throw new Error("SIMULATED_D1_BATCH_FAILURE");
      }
      return origBatch(stmts);
    };
    try {
      const moveRes = await SELF.fetch(testUrl("/dav/move-src.txt"), {
        method: "MOVE",
        headers: davAdmin({ Destination: testUrl("/dav/move-dst.txt"), Overwrite: "T" })
      });
      expect(moveRes.status).toBe(500);
    } finally {
      env.DB.batch = origBatch;
    }

    const dstRow = await env.DB.prepare("SELECT deleted_at FROM entries WHERE id = ?1").bind(dst.id).first();
    const srcRow = await env.DB.prepare("SELECT deleted_at FROM entries WHERE id = ?1").bind(src.id).first();
    expect(dstRow.deleted_at).toBeNull();
    expect(srcRow.deleted_at).toBeNull();

    // Create a read-only WebDAV token and verify PROPFIND touches last_used_at
    const { token: tokSecret, record } = await createApiToken({
      name: "dav-reader",
      scope: "none",
      webdav_access: "read"
    });

    const propRes = await SELF.fetch(testUrl("/dav/"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", tokSecret, { Depth: "0" })
    });
    expect(propRes.status).toBe(207);
    const tokRow = await env.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?1").bind(record.id).first();
    expect(tokRow.last_used_at).toBeTruthy();
  });
});
