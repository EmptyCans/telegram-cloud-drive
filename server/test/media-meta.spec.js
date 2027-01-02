import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  decodeMediaMetaHeader,
  encodeMediaMetaHeader,
  formatArtistAlbum,
  formatCompactDuration,
  formatEntryMediaSummary,
  getEntryMediaMeta,
  normalizeMediaMeta,
  rgbaToThumbHash,
  rgbaToThumbHashBase64,
  thumbHashToRGBA
} from "../../web/public/js/media/media-meta.js";
import { adminHeaders, testUrl } from "./helpers/seed.js";
import { telegramMock } from "./helpers/telegram-mock.js";

describe("Media Metadata, ThumbHash, & Single-Message Cover Thumbnail Pipeline", () => {
  it("encodes and decodes ThumbHash and UTF-8 CJK media headers cleanly", () => {
    const w = 16;
    const h = 12;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        rgba[i] = Math.round((x / w) * 240);
        rgba[i + 1] = Math.round((y / h) * 180);
        rgba[i + 2] = 160;
        rgba[i + 3] = 255;
      }
    }
    const hashBytes = rgbaToThumbHash(w, h, rgba);
    expect(hashBytes).toBeInstanceOf(Uint8Array);
    expect(hashBytes.byteLength).toBeGreaterThanOrEqual(20);
    expect(hashBytes.byteLength).toBeLessThanOrEqual(28);

    const decoded = thumbHashToRGBA(hashBytes);
    expect(decoded.w).toBe(32);
    expect(decoded.h).toBe(23);
    expect(decoded.rgba.byteLength).toBe(decoded.w * decoded.h * 4);

    const b64Hash = rgbaToThumbHashBase64(w, h, rgba);
    const sanitized = normalizeMediaMeta({
      duration: 234.567,
      width: 1920,
      height: 1080,
      codec: "FLAC",
      title: "七里香",
      artist: "周杰伦",
      album: "七里香",
      year: 2004,
      thumb_hash: b64Hash,
      has_thumb: true,
      gps_latitude: 31.2304,
      device_serial: "SECRET-IMEI"
    });
    expect(sanitized).toEqual({
      duration: 234.57,
      width: 1920,
      height: 1080,
      codec: "FLAC",
      title: "七里香",
      artist: "周杰伦",
      album: "七里香",
      year: 2004,
      thumb_hash: b64Hash,
      has_thumb: true
    });
    expect(sanitized).not.toHaveProperty("gps_latitude");
    expect(sanitized).not.toHaveProperty("device_serial");

    const hdr = encodeMediaMetaHeader(sanitized);
    expect(decodeMediaMetaHeader(hdr)).toEqual(sanitized);
    expect(formatCompactDuration(2438)).toBe("40:38");
    expect(formatArtistAlbum(sanitized, { includeYear: true })).toBe("周杰伦 · 七里香 (2004)");
    expect(formatEntryMediaSummary(sanitized, { includeDuration: true })).toBe("03:55 · 周杰伦 · 七里香");
  });

  it("attaches cover JPEG to Telegram sendDocument, sanitizes privacy fields, and serves ?thumb=1 vs 204 safely", async () => {
    const fakeJpeg = new Uint8Array(64);
    fakeJpeg[0] = 0xff;
    fakeJpeg[1] = 0xd8;
    fakeJpeg[2] = 0xff;
    fakeJpeg[3] = 0xe0;
    for (let i = 4; i < 62; i += 1) fakeJpeg[i] = i;
    fakeJpeg[62] = 0xff;
    fakeJpeg[63] = 0xd9;
    const thumbB64 = btoa(String.fromCharCode(...fakeJpeg));

    const dirtyMeta = {
      duration: 215.4,
      title: "夜曲",
      artist: "周杰伦",
      album: "十一月的萧邦",
      year: 2005,
      codec: "FLAC",
      thumb_hash: "YJqGPQw7sFlslqhFafSE+Q6oJ1h2",
      has_thumb: true,
      gps: "35.6895,139.6917",
      comment: "private note"
    };
    const rawMetaHdr = btoa(
      String.fromCharCode(...new TextEncoder().encode(JSON.stringify(dirtyMeta)))
    );

    const audioBody = new Uint8Array(256).fill(0x55);
    const upRes = await SELF.fetch(testUrl("/api/upload?name=nocturne.flac"), {
      method: "POST",
      headers: adminHeaders({
        "Content-Type": "audio/flac",
        "X-Media-Meta": rawMetaHdr,
        "X-Media-Thumb": thumbB64
      }),
      body: audioBody
    });
    expect(upRes.status).toBe(201);
    const created = await upRes.json();
    expect(telegramMock.sentMessages).toHaveLength(1);
    expect(telegramMock.sentMessages[0].thumbFileId).toBeTruthy();

    // Verify D1 row stripped gps & comment while keeping media + thumb_file_id
    const row = await env.DB.prepare("SELECT storage_meta FROM entries WHERE id = ?1")
      .bind(created.id)
      .first();
    const storedMeta = JSON.parse(row.storage_meta);
    expect(storedMeta.thumb_file_id).toBe(telegramMock.sentMessages[0].thumbFileId);
    expect(storedMeta.media).toMatchObject({
      duration: 215.4,
      title: "夜曲",
      artist: "周杰伦",
      album: "十一月的萧邦",
      year: 2005,
      codec: "FLAC",
      has_thumb: true
    });
    expect(storedMeta.media).not.toHaveProperty("gps");
    expect(storedMeta.media).not.toHaveProperty("comment");

    // Dedicated ?thumb=1 endpoint returns the 64-byte JPEG thumbnail (NOT the 256-byte audio file!)
    const thumbRes = await SELF.fetch(testUrl(`/api/entries/${created.id}/preview?thumb=1`), {
      headers: adminHeaders()
    });
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("Content-Type")).toBe("image/jpeg");
    expect(thumbRes.headers.get("ETag")).toContain("-thumb-");
    const returnedThumb = new Uint8Array(await thumbRes.arrayBuffer());
    expect(returnedThumb.byteLength).toBe(fakeJpeg.byteLength);

    // HEAD/GET on the main media stream emits X-Media-Meta
    const headRes = await SELF.fetch(testUrl(`/api/entries/${created.id}/download`), {
      method: "HEAD",
      headers: adminHeaders()
    });
    expect(headRes.status).toBe(200);
    const decodedHdr = decodeMediaMetaHeader(headRes.headers.get("X-Media-Meta"));
    expect(decodedHdr).toMatchObject({ title: "夜曲", artist: "周杰伦", duration: 215.4 });

    // Share the file and confirm public shares expose ONLY storage_meta.media (never thumb_file_id!)
    const sharePatch = await SELF.fetch(testUrl(`/api/entries/${created.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ share: true })
    });
    expect(sharePatch.status).toBe(200);
    const { share_code: shareCode } = await sharePatch.json();

    const pubListRes = await SELF.fetch(testUrl("/api/public-shares"));
    expect(pubListRes.status).toBe(200);
    const pubList = await pubListRes.json();
    const sharedItem = pubList.entries.find((e) => e.share_code === shareCode);
    expect(sharedItem).toBeTruthy();
    expect(sharedItem.storage_meta).not.toHaveProperty("thumb_file_id");
    expect(getEntryMediaMeta(sharedItem)).toMatchObject({ artist: "周杰伦", album: "十一月的萧邦" });

    // Public share ?thumb=1 also serves the thumbnail
    const pubThumbRes = await SELF.fetch(testUrl(`/api/share/${shareCode}/download?thumb=1`));
    expect(pubThumbRes.status).toBe(200);
    expect((await pubThumbRes.arrayBuffer()).byteLength).toBe(fakeJpeg.byteLength);

    // Upload a video WITHOUT thumbnail and confirm ?thumb=1 returns 204 No Content (never full video!)
    const rawVidRes = await SELF.fetch(testUrl("/api/upload?name=clip.mp4"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "video/mp4" }),
      body: new Uint8Array(512).fill(0x33)
    });
    expect(rawVidRes.status).toBe(201);
    const rawVid = await rawVidRes.json();

    const noThumbRes = await SELF.fetch(testUrl(`/api/entries/${rawVid.id}/preview?thumb=1`), {
      headers: adminHeaders()
    });
    expect(noThumbRes.status).toBe(204);

    // Lazy backfill via PATCH media_meta updates storage_meta.media cleanly
    const patchMetaRes = await SELF.fetch(testUrl(`/api/entries/${rawVid.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        media_meta: { duration: 2438.2, width: 1920, height: 1080, codec: "H.264" }
      })
    });
    expect(patchMetaRes.status).toBe(200);
    const entriesRes = await SELF.fetch(testUrl("/api/entries"), { headers: adminHeaders() });
    const { entries } = await entriesRes.json();
    const updatedVid = entries.find((e) => e.id === rawVid.id);
    expect(getEntryMediaMeta(updatedVid)).toEqual({
      duration: 2438.2,
      width: 1920,
      height: 1080,
      codec: "H.264"
    });
  });
});
