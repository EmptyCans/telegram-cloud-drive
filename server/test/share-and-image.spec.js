import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { encodeMediaMetaHeader } from "../../web/public/js/media/media-meta.js";
import {
  TEST_ADMIN_TOKEN,
  TEST_ORIGIN,
  TINY_PNG_BYTES,
  adminHeaders,
  readResponseText,
  seedFile,
  seedFolder,
  testUrl
} from "./helpers/seed.js";
import { telegramMock } from "./helpers/telegram-mock.js";

describe("Public Shares, Image Host Referer Guard & Streaming Edge Cases", () => {
  it("enforces share expiration, cross-origin embed protection, and image-host inbox read-only boundary", async () => {
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const activeAt = new Date(Date.now() + 3600_000).toISOString();

    await seedFile(env.DB, {
      name: "expired.txt",
      shareCode: "ExpShare1234",
      shareExpiresAt: expiredAt
    });
    const activeFile = await seedFile(env.DB, {
      name: "active.txt",
      content: "shared-file-body",
      shareCode: "ActShare1234",
      shareExpiresAt: activeAt
    });

    // Public list only exposes active shares
    const pubListRes = await SELF.fetch(testUrl("/api/public-shares"));
    expect(pubListRes.status).toBe(200);
    const { entries } = await pubListRes.json();
    expect(entries.map((s) => s.share_code)).toEqual(["ActShare1234"]);

    // Expired share returns 404
    expect((await SELF.fetch(testUrl("/s/ExpShare1234"))).status).toBe(404);
    expect(
      (
        await SELF.fetch(testUrl("/api/share/ExpShare1234/download"), {
          headers: { "Sec-Fetch-Site": "same-origin" }
        })
      ).status
    ).toBe(404);

    // Cross-site embed attempt blocked with 403, same-origin download succeeds
    const crossEmbed = await SELF.fetch(testUrl("/api/share/ActShare1234/download"), {
      headers: {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Dest": "image"
      }
    });
    expect(crossEmbed.status).toBe(403);

    const sameOriginDl = await SELF.fetch(testUrl("/api/share/ActShare1234/download"), {
      headers: { "Sec-Fetch-Site": "same-origin" }
    });
    expect(sameOriginDl.status).toBe(200);
    expect(await readResponseText(sameOriginDl)).toBe("shared-file-body");
    expect(activeFile.id).toBeTruthy();

    // Shared image-host folder allows guest browsing (GET) but blocks guest upload/mkdir (POST -> 403)
    await seedFolder(env.DB, {
      name: "PublicGallery",
      imageHost: true,
      shareCode: "ImgInbox1234"
    });
    expect((await SELF.fetch(testUrl("/api/inbox/ImgInbox1234"))).status).toBe(200);
    const guestUploadImgDir = await SELF.fetch(testUrl("/api/inbox/ImgInbox1234?name=spam.png"), {
      method: "POST",
      body: TINY_PNG_BYTES
    });
    expect(guestUploadImgDir.status).toBe(403);
  });

  it("defaults shared folders to read-only and requires explicit allow_upload opt-in for guest uploads and mkdir", async () => {
    const folder = await seedFolder(env.DB, { name: "SharedDocs" });

    // 1. Share folder without specifying allow_upload -> defaults to read-only (allow_upload: false)
    const shareRes = await SELF.fetch(testUrl(`/api/entries/${folder.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ share: true })
    });
    expect(shareRes.status).toBe(200);
    const shared = await shareRes.json();
    expect(shared.allow_upload).toBe(false);
    const code = shared.share_code;

    const getReadOnly = await (await SELF.fetch(testUrl(`/api/inbox/${code}`))).json();
    expect(getReadOnly.allowUpload).toBe(false);

    // Anonymous guest file upload and mkdir MUST be blocked with 403 by default
    const blockedUpload = await SELF.fetch(testUrl(`/api/inbox/${code}?name=guest.txt`), {
      method: "POST",
      body: "unwanted-anonymous-upload"
    });
    expect(blockedUpload.status).toBe(403);

    const blockedMkdir = await SELF.fetch(testUrl(`/api/inbox/${code}?action=mkdir`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "AnonDir" })
    });
    expect(blockedMkdir.status).toBe(403);

    // 2. Explicitly opt in to allow_upload: true -> guest mkdir and upload into subfolder succeed
    const enableRes = await SELF.fetch(testUrl(`/api/entries/${folder.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ share: true, allow_upload: true })
    });
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()).allow_upload).toBe(true);

    const getWritable = await (await SELF.fetch(testUrl(`/api/inbox/${code}`))).json();
    expect(getWritable.allowUpload).toBe(true);

    const mkdirRes = await SELF.fetch(testUrl(`/api/inbox/${code}?action=mkdir`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Submissions" })
    });
    expect(mkdirRes.status).toBe(201);
    const { folder_code: subCode } = await mkdirRes.json();
    expect(subCode).toHaveLength(18);

    // Subfolder inherits root allow_upload: true
    const subGet = await (await SELF.fetch(testUrl(`/api/inbox/${subCode}`))).json();
    expect(subGet.allowUpload).toBe(true);

    const guestUp = await SELF.fetch(testUrl(`/api/inbox/${subCode}?name=homework.png`), {
      method: "POST",
      body: TINY_PNG_BYTES
    });
    expect(guestUp.status).toBe(201);

    // 3. Turning on image_host automatically clears allow_upload back to false
    const imgRes = await SELF.fetch(testUrl(`/api/entries/${folder.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ image_host: true })
    });
    expect(imgRes.status).toBe(200);
    expect(await imgRes.json()).toEqual({ image_host: true, allow_upload: false });

    const afterImgUpload = await SELF.fetch(testUrl(`/api/inbox/${subCode}?name=after.txt`), {
      method: "POST",
      body: "blocked-again"
    });
    expect(afterImgUpload.status).toBe(403);
  });

  it("aborts oversized headerless multipart/form-data streams with 413 and serves static security headers", async () => {
    // 1. Static asset security headers from public/_headers via Workers Static Assets binding
    for (const pagePath of ["/", "/admin", "/inbox", "/html-preview"]) {
      const pageRes = await env.ASSETS.fetch(testUrl(pagePath));
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(pageRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
      expect(pageRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(pageRes.headers.get("Referrer-Policy")).toBe("same-origin");
    }
    const jsRes = await env.ASSETS.fetch(testUrl("/js/pages/app.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // 2. Configure 1 MiB maxUploadMiB and stream a chunked multipart upload without Content-Length
    const cfgRes = await SELF.fetch(testUrl("/api/config"), {
      method: "PUT",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: "云盘", description: "", maxUploadMiB: 1 })
    });
    expect(cfgRes.status).toBe(200);

    const imgDir = await seedFolder(env.DB, { name: "BoundedBed", imageHost: true });

    // Valid small multipart upload succeeds via zero-copy Blob path
    const okForm = new FormData();
    okForm.set("file", new Blob([TINY_PNG_BYTES], { type: "image/png" }), "ok.png");
    const okRes = await SELF.fetch(testUrl(`/api/image/${imgDir.id}`), {
      method: "POST",
      headers: adminHeaders(),
      body: okForm
    });
    expect(okRes.status).toBe(201);

    // Oversized chunked multipart stream (omitting Content-Length) aborts early with 413 before pulling all chunks
    const boundary = "----tcdBoundaryOverflowCheck";
    const preamble = new TextEncoder().encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.png"\r\nContent-Type: image/png\r\n\r\n`
    );
    const chunkPayload = new Uint8Array(256 * 1024); // 256 KiB per pull
    chunkPayload.set(TINY_PNG_BYTES, 0);
    const totalDataChunks = 16; // 4 MiB total if unguarded; 1 MiB + 64 KiB cap must stop around chunk 5
    let pulledDataChunks = 0;

    const oversizedStream = new ReadableStream({
      pull(controller) {
        if (pulledDataChunks === 0) {
          pulledDataChunks += 1;
          const first = new Uint8Array(preamble.byteLength + chunkPayload.byteLength);
          first.set(preamble, 0);
          first.set(chunkPayload, preamble.byteLength);
          controller.enqueue(first);
          return;
        }
        if (pulledDataChunks < totalDataChunks) {
          pulledDataChunks += 1;
          controller.enqueue(chunkPayload);
          return;
        }
        controller.enqueue(new TextEncoder().encode(`\r\n--${boundary}--\r\n`));
        controller.close();
      }
    });

    const overRes = await SELF.fetch(testUrl(`/api/image/${imgDir.id}`), {
      method: "POST",
      headers: adminHeaders({
        "Content-Type": `multipart/form-data; boundary=${boundary}`
      }),
      body: oversizedStream,
      duplex: "half"
    });
    expect(overRes.status).toBe(413);
    expect(pulledDataChunks).toBeLessThan(totalDataChunks);
  });

  it("enforces hierarchical Referer allowlist narrowing, single-image 403 block, and short-code reset", async () => {
    const parent = await seedFolder(env.DB, {
      name: "CDN",
      imageHost: true,
      refererAllowlist: ["*.example.com"]
    });
    const child = await seedFolder(env.DB, {
      parentId: parent.id,
      name: "Blog",
      imageHost: true
    });

    // Widening child allowlist outside *.example.com must fail with 400
    const widenRes = await SELF.fetch(testUrl(`/api/entries/${child.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ referer_allowlist: ["evil.org"] })
    });
    expect(widenRes.status).toBe(400);

    // Narrowing child allowlist to blog.example.com succeeds
    const narrowRes = await SELF.fetch(testUrl(`/api/entries/${child.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ referer_allowlist: ["blog.example.com"] })
    });
    expect(narrowRes.status).toBe(200);

    // Upload image into child folder
    const uploadRes = await SELF.fetch(
      testUrl(`/api/upload?parent=${child.id}&name=banner.png`),
      {
        method: "POST",
        headers: adminHeaders({ "Content-Type": "image/png" }),
        body: TINY_PNG_BYTES
      }
    );
    expect(uploadRes.status).toBe(201);
    const uploaded = await uploadRes.json();
    const oldCode = uploaded.image_code;
    expect(oldCode).toMatch(/^[A-Za-z0-9_-]{12}$/);

    // Empty Referer -> 403; parent sibling domain -> 403; allowed narrowed domain -> 200
    expect((await SELF.fetch(testUrl(`/i/${oldCode}.png`))).status).toBe(403);
    expect(
      (
        await SELF.fetch(testUrl(`/i/${oldCode}.png`), {
          headers: { Referer: "https://shop.example.com/item" }
        })
      ).status
    ).toBe(403);

    const okImg = await SELF.fetch(testUrl(`/i/${oldCode}.png`), {
      headers: { Referer: "https://blog.example.com/article-1" }
    });
    expect(okImg.status).toBe(200);
    const imgEtag = okImg.headers.get("ETag");
    expect(imgEtag).toBeTruthy();

    // Wait briefly for waitUntil view counter write, then verify 304 and HEAD do NOT increment image_views
    await new Promise((r) => setTimeout(r, 20));
    const viewsAfter200 = await env.DB.prepare("SELECT image_views FROM entries WHERE id = ?1")
      .bind(uploaded.id)
      .first();
    expect(viewsAfter200.image_views).toBe(1);

    const img304 = await SELF.fetch(testUrl(`/i/${oldCode}.png`), {
      headers: {
        Referer: "https://blog.example.com/article-1",
        "If-None-Match": imgEtag
      }
    });
    expect(img304.status).toBe(304);

    const imgHead = await SELF.fetch(testUrl(`/i/${oldCode}.png`), {
      method: "HEAD",
      headers: { Referer: "https://blog.example.com/article-1" }
    });
    expect(imgHead.status).toBe(200);

    await new Promise((r) => setTimeout(r, 20));
    const viewsAfter304AndHead = await env.DB.prepare("SELECT image_views FROM entries WHERE id = ?1")
      .bind(uploaded.id)
      .first();
    expect(viewsAfter304AndHead.image_views).toBe(1);

    // Block single image -> 403
    await SELF.fetch(testUrl(`/api/entries/${uploaded.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ image_blocked: true })
    });
    expect(
      (
        await SELF.fetch(testUrl(`/i/${oldCode}.png`), {
          headers: { Referer: "https://blog.example.com/article-1" }
        })
      ).status
    ).toBe(403);

    // Reset image code -> unblocks, resets views, invalidates oldCode (404), activates newCode (200)
    const resetRes = await SELF.fetch(testUrl(`/api/entries/${uploaded.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reset_image_code: true })
    });
    expect(resetRes.status).toBe(200);
    const { image_code: newCode } = await resetRes.json();
    expect(newCode).not.toBe(oldCode);

    expect(
      (
        await SELF.fetch(testUrl(`/i/${oldCode}.png`), {
          headers: { Referer: "https://blog.example.com/article-1" }
        })
      ).status
    ).toBe(404);
    expect(
      (
        await SELF.fetch(testUrl(`/i/${newCode}.png`), {
          headers: { Referer: "https://blog.example.com/article-1" }
        })
      ).status
    ).toBe(200);
  });

  it("supports ETag 304 short-circuit and automatically refreshes stale cached Telegram file_path", async () => {
    const file = await seedFile(env.DB, {
      name: "cache-test.bin",
      content: "0123456789abcdef"
    });

    const first = await SELF.fetch(testUrl(`/api/entries/${file.id}/download`), {
      headers: adminHeaders()
    });
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const requestsBefore304 = telegramMock.requests.length;
    const notModified = await SELF.fetch(testUrl(`/api/entries/${file.id}/download`), {
      headers: adminHeaders({ "If-None-Match": etag })
    });
    expect(notModified.status).toBe(304);
    expect(telegramMock.requests.length).toBe(requestsBefore304);

    // Rotate underlying Telegram file_path so Worker's in-memory filePathCache becomes stale (404 once)
    telegramMock.rotateFilePath(file.fileId);
    const afterRotate = await SELF.fetch(testUrl(`/api/entries/${file.id}/download`), {
      headers: adminHeaders()
    });
    expect(afterRotate.status).toBe(200);
    expect(await readResponseText(afterRotate)).toBe("0123456789abcdef");
  });

  it("returns 416 Range Not Satisfiable instead of 502 when Range exceeds file size or uses bytes=-", async () => {
    const file = await seedFile(env.DB, {
      name: "short.txt",
      content: "0123456789"
    });

    const res = await SELF.fetch(testUrl(`/api/entries/${file.id}/download`), {
      headers: adminHeaders({ Range: "bytes=50-60" })
    });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */10");

    const emptyDash = await SELF.fetch(testUrl(`/api/entries/${file.id}/download`), {
      headers: adminHeaders({ Range: "bytes=-" })
    });
    expect(emptyDash.status).toBe(416);
  });

  it("supports HEAD probes on /api/entries/:id/download and /api/share/:code/download", async () => {
    const file = await seedFile(env.DB, {
      name: "probe.bin",
      content: "0123456789",
      shareCode: "HeadShr12345"
    });

    const adminHead = await SELF.fetch(testUrl(`/api/entries/${file.id}/download`), {
      method: "HEAD",
      headers: adminHeaders()
    });
    expect(adminHead.status).toBe(200);
    expect(adminHead.headers.get("Content-Length")).toBe("10");

    const shareHead = await SELF.fetch(testUrl("/api/share/HeadShr12345/download"), {
      method: "HEAD",
      headers: { "Sec-Fetch-Site": "same-origin" }
    });
    expect(shareHead.status).toBe(200);
    expect(shareHead.headers.get("Content-Length")).toBe("10");
  });

  it("preserves Content-Range header on HEAD requests with a valid Range", async () => {
    const folder = await seedFolder(env.DB, { name: "ImgHead", imageHost: true });
    await seedFile(env.DB, {
      parentId: folder.id,
      name: "pic.png",
      mime: "image/png",
      content: TINY_PNG_BYTES,
      imageCode: "HeadPng12345"
    });

    const rangedHead = await SELF.fetch(testUrl("/i/HeadPng12345.png"), {
      method: "HEAD",
      headers: { Range: "bytes=0-3" }
    });
    expect(rangedHead.status).toBe(206);
    expect(rangedHead.headers.get("Content-Range")).toBe(`bytes 0-3/${TINY_PNG_BYTES.byteLength}`);
  });

  it("mints stateless HMAC single-file stream URLs for external players and invalidates them on revoke-all", async () => {
    const videoA = await seedFile(env.DB, {
      name: "episode 01.mp4",
      mime: "video/mp4",
      content: "0123456789ABCDEF-CLOUD-STREAM"
    });
    const videoB = await seedFile(env.DB, {
      name: "episode 02.mp4",
      mime: "video/mp4",
      content: "OTHER-SECRET-VIDEO"
    });
    const mtprotoOnly = await seedFile(env.DB, {
      name: "huge-local.mkv",
      mime: "video/x-matroska",
      size: 100 * 1024 * 1024,
      fileId: null,
      messageId: 8801,
      storageMode: "mtproto"
    });

    // 1. Unauthenticated mint request -> 401; invalid TTL -> 400; MTProto client-only file -> 422
    expect((await SELF.fetch(testUrl(`/api/entries/${videoA.id}/stream-url`), { method: "POST" })).status).toBe(401);

    const badTtl = await SELF.fetch(testUrl(`/api/entries/${videoA.id}/stream-url`), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ttl: 10 })
    });
    expect(badTtl.status).toBe(400);

    const mtprotoMint = await SELF.fetch(testUrl(`/api/entries/${mtprotoOnly.id}/stream-url`), {
      method: "POST",
      headers: adminHeaders()
    });
    expect(mtprotoMint.status).toBe(422);

    // 2. Mint via Cookie-authenticated web session (1-hour default TTL)
    const loginRes = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN })
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = loginRes.headers.get("Set-Cookie").split(";")[0];

    const mintRes = await SELF.fetch(testUrl(`/api/entries/${videoA.id}/stream-url`), {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: TEST_ORIGIN,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ ttl: 3600 })
    });
    expect(mintRes.status).toBe(200);
    const minted = await mintRes.json();
    expect(minted.expires_in).toBe(3600);
    const parsedUrl = new URL(minted.url);
    expect(parsedUrl.pathname).toBe(`/api/entries/${videoA.id}/download/episode%2001.mp4`);
    expect(parsedUrl.searchParams.get("exp")).toMatch(/^\d+$/);
    expect(parsedUrl.searchParams.get("sig")).toBeTruthy();

    // 3. External player (no Cookie, no Authorization) can HEAD probe and Range stream both with and without filename suffix
    const headRes = await SELF.fetch(minted.url, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(headRes.headers.get("Content-Disposition")).toContain("inline;");
    expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");

    const rangeRes = await SELF.fetch(minted.url, {
      headers: { Range: "bytes=10-15" }
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe("bytes 10-15/29");
    expect(await readResponseText(rangeRes)).toBe("ABCDEF");

    const bareDownloadUrl = testUrl(`/api/entries/${videoA.id}/download${parsedUrl.search}`);
    const bareRes = await SELF.fetch(bareDownloadUrl, {
      headers: { Range: "bytes=0-3" }
    });
    expect(bareRes.status).toBe(206);
    expect(await readResponseText(bareRes)).toBe("0123");

    // 4. Strictly bound to entryId, exp, and GET/HEAD methods
    const crossEntryUrl = testUrl(`/api/entries/${videoB.id}/download${parsedUrl.search}`);
    expect((await SELF.fetch(crossEntryUrl)).status).toBe(401);

    const tamperedExp = new URL(minted.url);
    tamperedExp.searchParams.set("exp", String(Number(parsedUrl.searchParams.get("exp")) + 1));
    expect((await SELF.fetch(tamperedExp.href)).status).toBe(401);

    const deleteWithSig = await SELF.fetch(testUrl(`/api/entries/${videoA.id}${parsedUrl.search}`), {
      method: "DELETE"
    });
    expect(deleteWithSig.status).toBe(401);

    // 5. Global revoke-all bumps session_version and immediately invalidates previously minted stream URLs
    const revokeAllRes = await SELF.fetch(testUrl("/api/session/revoke-all"), {
      method: "POST",
      headers: adminHeaders()
    });
    expect(revokeAllRes.status).toBe(200);

    const afterRevokeRes = await SELF.fetch(minted.url);
    expect(afterRevokeRes.status).toBe(401);
  });

  it("serves 0-byte direct files with 200 empty body on /api/entries/:id/download", async () => {
    const regRes = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        name: "zero.txt",
        size: 0,
        mime: "text/plain",
        storage_mode: "direct"
      })
    });
    expect(regRes.status).toBe(201);
    const created = await regRes.json();

    const dlRes = await SELF.fetch(testUrl(`/api/entries/${created.id}/download`), {
      headers: adminHeaders()
    });
    expect(dlRes.status).toBe(200);
    expect(await readResponseText(dlRes)).toBe("");
  });

  it("does not persist empty auto-created subfolders when image upload fails magic-byte validation", async () => {
    const rootImg = await seedFolder(env.DB, { name: "BedRoot", imageHost: true });

    const badImgRes = await SELF.fetch(
      testUrl(`/api/image/${rootImg.id}?path=2026/12/bad-batch&name=fake.png`),
      {
        method: "POST",
        headers: adminHeaders({ "Content-Type": "image/png" }),
        body: "this is plain text, not PNG magic bytes"
      }
    );
    expect(badImgRes.status).toBe(400);

    // Also verify iPhone HEIC ftypmif1+heic container is NOT misclassified as image/avif
    const heicHeader = new Uint8Array([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // "ftyp"
      0x6d, 0x69, 0x66, 0x31, // major_brand: "mif1"
      0x00, 0x00, 0x00, 0x00,
      0x6d, 0x69, 0x66, 0x31, // compat: "mif1"
      0x68, 0x65, 0x69, 0x63  // compat: "heic" (NOT avif)
    ]);
    const heicRes = await SELF.fetch(
      testUrl(`/api/image/${rootImg.id}?path=2026/12/heic-batch&name=photo.heic`),
      {
        method: "POST",
        headers: adminHeaders({ "Content-Type": "image/heic" }),
        body: heicHeader
      }
    );
    expect(heicRes.status).toBe(400);

    const { results: folders } = await env.DB.prepare(
      "SELECT name FROM entries WHERE kind = 'folder' AND deleted_at IS NULL"
    ).all();
    expect(folders.map((f) => f.name)).toEqual(["BedRoot"]);
  });

  it("supports server-side /api/links filtering & bulk expired purge, /api/public-shares total count, and tightening parent referer_allowlist validation", async () => {
    const parent = await seedFolder(env.DB, { name: "AlbumRoot", imageHost: true });
    await seedFolder(env.DB, {
      parentId: parent.id,
      name: "ChildWide",
      imageHost: true,
      refererAllowlist: ["other.example.net"]
    });

    // Tightening parent allowlist to exclude child's explicit allowlist must fail with 409
    const tightenRes = await SELF.fetch(testUrl(`/api/entries/${parent.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ referer_allowlist: ["blog.example.com"] })
    });
    expect(tightenRes.status).toBe(409);

    // Seed active + expired shares and verify /api/public-shares total & /api/links filter + purge
    await seedFile(env.DB, {
      parentId: parent.id,
      name: "active-doc.txt",
      content: "hello",
      shareCode: "ActLink12345"
    });
    const expiredItem = await seedFile(env.DB, {
      parentId: parent.id,
      name: "old-expired.txt",
      content: "old",
      shareCode: "ExpLink12345"
    });
    await env.DB.prepare("UPDATE entries SET share_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1")
      .bind(expiredItem.id)
      .run();

    const pubRes = await SELF.fetch(testUrl("/api/public-shares?offset=0"));
    expect(pubRes.status).toBe(200);
    const pubJson = await pubRes.json();
    expect(pubJson.total).toBe(1);
    expect(pubJson.entries[0].id).toBeTruthy();

    const searchRes = await SELF.fetch(testUrl("/api/links?q=albumroot/active&status=active"), {
      headers: adminHeaders()
    });
    expect(searchRes.status).toBe(200);
    const searchJson = await searchRes.json();
    expect(searchJson.links.map((l) => l.name)).toEqual(["active-doc.txt"]);
    expect(searchJson.expiredCount).toBe(1);

    const purgeRes = await SELF.fetch(testUrl("/api/links?expired=1"), {
      method: "DELETE",
      headers: adminHeaders()
    });
    expect(purgeRes.status).toBe(200);
    expect((await purgeRes.json()).cleared).toBe(1);

    const afterPurge = await SELF.fetch(testUrl("/api/links?status=expired"), {
      headers: adminHeaders()
    });
    expect((await afterPurge.json()).links).toEqual([]);
  });

  it("enables private Byte-Range browser caching for inline audio/video streams while keeping attachment downloads no-cache", async () => {
    const mediaItem = await seedFile(env.DB, {
      name: "episode-01.mp4",
      mime: "video/mp4",
      content: "0123456789abcdef0123456789abcdef",
      shareCode: "VidShare1234"
    });

    // 1. Inline media preview (?preview=1) returns private, max-age=1800 and 206 Partial Content
    const inlineRangeRes = await SELF.fetch(
      testUrl(`/api/entries/${mediaItem.id}/download?preview=1`),
      {
        headers: adminHeaders({ Range: "bytes=0-15" })
      }
    );
    expect(inlineRangeRes.status).toBe(206);
    expect(inlineRangeRes.headers.get("Cache-Control")).toBe("private, max-age=1800");
    expect(inlineRangeRes.headers.get("Vary")).toContain("Cookie");
    const etagV1 = inlineRangeRes.headers.get("ETag");
    expect(etagV1).toBeTruthy();
    expect(await readResponseText(inlineRangeRes)).toBe("0123456789abcdef");

    // 2. Public share inline media preview also uses private, max-age=1800 (not public edge cache)
    const shareInlineRes = await SELF.fetch(
      testUrl("/api/share/VidShare1234/download?preview=1"),
      {
        headers: { "Sec-Fetch-Site": "same-origin", Range: "bytes=4-11" }
      }
    );
    expect(shareInlineRes.status).toBe(206);
    expect(shareInlineRes.headers.get("Cache-Control")).toBe("private, max-age=1800");
    expect(await readResponseText(shareInlineRes)).toBe("456789ab");

    // 3. Explicit attachment download (no ?preview=1) stays private, no-cache
    const attachRes = await SELF.fetch(
      testUrl(`/api/entries/${mediaItem.id}/download`),
      {
        headers: adminHeaders()
      }
    );
    expect(attachRes.status).toBe(200);
    expect(attachRes.headers.get("Cache-Control")).toBe("private, no-cache");
    await attachRes.body?.cancel();

    // 4. Overwriting/bumping sync_seq invalidates ETag so stale slices are never mixed
    await env.DB.prepare("UPDATE entries SET sync_seq = sync_seq + 1 WHERE id = ?1")
      .bind(mediaItem.id)
      .run();
    const afterUpdateRes = await SELF.fetch(
      testUrl(`/api/entries/${mediaItem.id}/download?preview=1`),
      {
        headers: adminHeaders({ Range: "bytes=0-7" })
      }
    );
    expect(afterUpdateRes.status).toBe(206);
    expect(afterUpdateRes.headers.get("ETag")).not.toBe(etagV1);
    await afterUpdateRes.body?.cancel();
  });

  it("upgrades image-host folders to media-host (audio/video hotlinks + optional CDN edge cache) and strictly rejects non-media entries", async () => {
    const mediaDir = await seedFolder(env.DB, { name: "MediaWall", imageHost: true });
    const normalDir = await seedFolder(env.DB, { name: "DocsMixed", imageHost: false });

    // Build valid MP4 (ftypisom) and MP3 (ID3v2) binary payloads
    const mp4Bytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // "ftyp"
      0x69, 0x73, 0x6f, 0x6d, // "isom"
      0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d,
      0x6d, 0x70, 0x34, 0x32,
      ...new TextEncoder().encode("0123456789ABCDEF-MP4-MEDIA-PAYLOAD")
    ]);
    const mp3Bytes = new Uint8Array([
      0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // ID3v2.4 header
      ...new TextEncoder().encode("AUDIO-PAYLOAD-BYTES-FOR-RANGE-TEST")
    ]);

    // 1. Uploading MP4 (with X-Media-Meta & X-Media-Thumb) via /api/upload and MP3 via /api/image into media-host succeeds
    const encodedMeta = encodeMediaMetaHeader({ duration: 125.4, width: 1920, height: 1080, codec: "H.264" });
    const fakeJpeg = new Uint8Array(64);
    fakeJpeg[0] = 0xff;
    fakeJpeg[1] = 0xd8;
    fakeJpeg[2] = 0xff;
    fakeJpeg[3] = 0xe0;
    fakeJpeg[62] = 0xff;
    fakeJpeg[63] = 0xd9;
    const thumbB64 = btoa(String.fromCharCode(...fakeJpeg));
    const upVidRes = await SELF.fetch(testUrl(`/api/upload?parent=${mediaDir.id}&name=demo.mp4`), {
      method: "POST",
      headers: adminHeaders({
        "Content-Type": "video/mp4",
        "X-Media-Meta": encodedMeta,
        "X-Media-Thumb": thumbB64
      }),
      body: mp4Bytes
    });
    expect(upVidRes.status).toBe(201);
    const vidPayload = await upVidRes.json();
    expect(vidPayload.image_code).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(vidPayload.url).toContain(`/i/${vidPayload.image_code}.mp4`);
    expect(vidPayload.html).toContain("<video controls");
    expect(vidPayload.markdown).toContain("<video controls");

    // Verify CORS OPTIONS preflight for cross-origin JS Range players & embedded lyrics head-slice probes
    const preflightRes = await SELF.fetch(testUrl(`/i/${vidPayload.image_code}.mp4`), {
      method: "OPTIONS"
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflightRes.headers.get("Access-Control-Allow-Headers")).toContain("Range");
    expect(preflightRes.headers.get("Access-Control-Expose-Headers")).toContain("Content-Range");
    expect(preflightRes.headers.get("Access-Control-Expose-Headers")).toContain("X-Media-Meta");

    const mp3Form = new FormData();
    mp3Form.set("file", new Blob([mp3Bytes], { type: "audio/mpeg" }), "bgm.mp3");
    const upAudRes = await SELF.fetch(testUrl(`/api/image/${mediaDir.id}`), {
      method: "POST",
      headers: adminHeaders(),
      body: mp3Form
    });
    expect(upAudRes.status).toBe(201);
    const audPayload = await upAudRes.json();
    expect(audPayload.url).toContain(`/i/${audPayload.image_code}.mp3`);
    expect(audPayload.html).toContain("<audio controls");

    // Companion subtitle (.vtt) and lyrics (.lrc) sidecar files are accepted in media-host folders, while disguised HTML/binary is blocked
    const upVttRes = await SELF.fetch(testUrl(`/api/upload?parent=${mediaDir.id}&name=demo.zh.vtt`), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "text/vtt" }),
      body: "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n流式视频外挂字幕测试\n"
    });
    expect(upVttRes.status).toBe(201);
    const vttPayload = await upVttRes.json();
    expect(vttPayload.html).toContain('<track kind="subtitles"');
    const vttDirect = await SELF.fetch(testUrl(`/i/${vttPayload.image_code}.vtt`));
    expect(vttDirect.status).toBe(200);
    expect(vttDirect.headers.get("Content-Type")).toBe("text/vtt; charset=utf-8");
    expect(await readResponseText(vttDirect)).toContain("流式视频外挂字幕测试");

    const upLrcRes = await SELF.fetch(testUrl(`/api/upload?parent=${mediaDir.id}&name=bgm.lrc`), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "text/plain" }),
      body: "[ti:BGM]\n[00:01.00]第一句同步歌词\n"
    });
    expect(upLrcRes.status).toBe(201);

    const fakeHtmlSrt = await SELF.fetch(testUrl(`/api/upload?parent=${mediaDir.id}&name=xss.srt`), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "text/plain" }),
      body: "<!doctype html><html><script>alert(1)</script></html>"
    });
    expect(fakeHtmlSrt.status).toBe(400);

    // 2. By default (mediaEdgeCache = false), audio/video /i/ streams bypass Cloudflare edge cache (X-Edge-Cache: BYPASS) and expose X-Media-Meta & ?thumb=1
    const vidThumbRes = await SELF.fetch(testUrl(`/i/${vidPayload.image_code}.mp4?thumb=1`));
    expect(vidThumbRes.status).toBe(200);
    expect(vidThumbRes.headers.get("Content-Type")).toBe("image/jpeg");
    await vidThumbRes.body?.cancel();

    const vidRangeBypass = await SELF.fetch(testUrl(`/i/${vidPayload.image_code}.mp4`), {
      headers: { Range: "bytes=0-15" }
    });
    expect(vidRangeBypass.status).toBe(206);
    expect(vidRangeBypass.headers.get("Content-Type")).toBe("video/mp4");
    expect(vidRangeBypass.headers.get("X-Edge-Cache")).toBe("BYPASS");
    expect(vidRangeBypass.headers.get("X-Media-Meta")).toBeTruthy();
    expect(vidRangeBypass.headers.get("Access-Control-Expose-Headers")).toContain("Content-Range");
    expect(vidRangeBypass.headers.get("Cache-Control")).toBe("private, max-age=1800");
    expect((await vidRangeBypass.arrayBuffer()).byteLength).toBe(16);

    // 3. Enabling mediaEdgeCache = true via PUT /api/config activates edge caching + Range slicing on /i/ audio/video
    const enableCdnRes = await SELF.fetch(testUrl("/api/config"), {
      method: "PUT",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: "云盘", description: "", maxUploadMiB: 20, mediaEdgeCache: true })
    });
    expect(enableCdnRes.status).toBe(200);
    expect((await enableCdnRes.json()).mediaEdgeCache).toBe(true);

    // First full-range stream (Range: bytes=0-) misses edge cache and populates caches.default via zero-copy tee
    const firstStream = await SELF.fetch(testUrl(`/i/${audPayload.image_code}.mp3`), {
      headers: { Range: "bytes=0-" }
    });
    expect(firstStream.status).toBe(206);
    expect(firstStream.headers.get("X-Edge-Cache")).toBe("MISS");
    expect(firstStream.headers.get("Cache-Control")).toBe("public, max-age=604800");
    expect((await firstStream.arrayBuffer()).byteLength).toBe(mp3Bytes.byteLength);
    await new Promise((r) => setTimeout(r, 25));

    // Subsequent Range seek hits Cloudflare edge cache directly without contacting Telegram!
    const tgReqCountBeforeHit = telegramMock.requests.length;
    const seekHit = await SELF.fetch(testUrl(`/i/${audPayload.image_code}.mp3`), {
      headers: { Range: "bytes=10-22" }
    });
    expect(seekHit.status).toBe(206);
    expect(seekHit.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(seekHit.headers.get("Content-Range")).toBe(`bytes 10-22/${mp3Bytes.byteLength}`);
    expect(await readResponseText(seekHit)).toBe("AUDIO-PAYLOAD");
    expect(telegramMock.requests.length).toBe(tgReqCountBeforeHit);

    // Resetting short code also works for audio/video entries
    const resetAudRes = await SELF.fetch(testUrl(`/api/entries/${audPayload.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reset_image_code: true })
    });
    expect(resetAudRes.status).toBe(200);

    // 4. Non-media purity enforcement across upload, rename, move, register, and enabling image_host
    // 4a. Uploading .txt or disguised non-media file into mediaDir via /api/upload -> 400
    const txtInMedia = await SELF.fetch(testUrl(`/api/upload?parent=${mediaDir.id}&name=note.txt`), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "text/plain" }),
      body: "plain text note not allowed in media wall"
    });
    expect(txtInMedia.status).toBe(400);

    const fakeMp3TxtExt = await SELF.fetch(testUrl(`/api/upload?parent=${mediaDir.id}&name=sneaky.txt`), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "audio/mpeg" }),
      body: mp3Bytes
    });
    expect(fakeMp3TxtExt.status).toBe(400);

    // 4b. Renaming a media file inside mediaDir to a non-media extension (.txt) -> 400
    const badRename = await SELF.fetch(testUrl(`/api/entries/${vidPayload.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "demo.txt" })
    });
    expect(badRename.status).toBe(400);

    // 4c. Moving a non-media file or a folder containing non-media files into mediaDir -> 400 / 409
    const docFile = await seedFile(env.DB, {
      parentId: normalDir.id,
      name: "report.pdf",
      mime: "application/pdf",
      content: "%PDF-1.7-fake"
    });
    const moveDocIntoMedia = await SELF.fetch(testUrl(`/api/entries/${docFile.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ parent: mediaDir.id })
    });
    expect(moveDocIntoMedia.status).toBe(400);

    const moveMixedDirIntoMedia = await SELF.fetch(testUrl(`/api/entries/${normalDir.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ parent: mediaDir.id })
    });
    expect(moveMixedDirIntoMedia.status).toBe(409);

    // 4d. Enabling image_host on a folder that already contains non-media files -> 409
    const enableOnMixed = await SELF.fetch(testUrl(`/api/entries/${normalDir.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ image_host: true })
    });
    expect(enableOnMixed.status).toBe(409);

    // 4e. Registering an mtproto or non-media entry into mediaDir -> 400
    const regMtprotoInMedia = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        parent: mediaDir.id,
        name: "big.mp4",
        mime: "video/mp4",
        size: 50 * 1024 * 1024,
        storage_mode: "mtproto",
        telegram_chat_id: "-1001234567890",
        telegram_message_id: "999"
      })
    });
    expect(regMtprotoInMedia.status).toBe(400);
  });
});
