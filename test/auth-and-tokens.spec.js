import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  TINY_PNG_BYTES,
  adminHeaders,
  basicAuthHeaders,
  createApiToken,
  seedFile,
  seedFolder,
  testUrl
} from "./helpers/seed.js";

describe("Authentication Isolation & API Token Governance", () => {
  it("isolates admin endpoints from anonymous requests, bad tokens, and scoped API tokens", async () => {
    const { token: scopedToken } = await createApiToken({
      name: "All Upload Token",
      scope: "all",
      webdav_access: "readwrite"
    });

    for (const path of ["/api/entries", "/api/folders", "/api/tokens", "/api/links", "/api/sync"]) {
      const noAuth = await SELF.fetch(testUrl(path));
      expect(noAuth.status).toBe(401);

      const badAuth = await SELF.fetch(testUrl(path), {
        headers: { Authorization: "Bearer wrong-secret-token" }
      });
      expect(badAuth.status).toBe(401);

      // Scoped API tokens must never gain access to admin control-plane endpoints
      const apiTokenAsAdmin = await SELF.fetch(testUrl(path), {
        headers: { Authorization: `Bearer ${scopedToken}` }
      });
      expect(apiTokenAsAdmin.status).toBe(401);
    }
  });

  it("validates token creation constraints and enforces scope × webdav_access matrix", async () => {
    // Reject useless token with neither upload scope nor WebDAV access
    const emptyPermRes = await SELF.fetch(testUrl("/api/tokens"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "Empty", scope: "none", webdav_access: "none" })
    });
    expect(emptyPermRes.status).toBe(400);

    // Reject image-scoped token bound to a non-image-host folder
    const normalFolder = await seedFolder(env.DB, { name: "Docs", imageHost: false });
    const badImageFolderRes = await SELF.fetch(testUrl("/api/tokens"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        name: "Bad Image Folder",
        scope: "image",
        default_folder_id: normalFolder.id
      })
    });
    expect(badImageFolderRes.status).toBe(400);

    const imgFolder = await seedFolder(env.DB, { name: "Images", imageHost: true });
    const { token: imageOnlyToken } = await createApiToken({
      name: "PicGo Only",
      scope: "image",
      webdav_access: "none",
      default_folder_id: imgFolder.id
    });

    // Image-only token allowed on /api/image, blocked on /api/external/upload and /dav
    const imgUpRes = await SELF.fetch(testUrl("/api/image?name=shot.png"), {
      method: "POST",
      headers: { Authorization: `Bearer ${imageOnlyToken}`, "Content-Type": "image/png" },
      body: TINY_PNG_BYTES
    });
    expect(imgUpRes.status).toBe(201);

    const extUpBlocked = await SELF.fetch(testUrl("/api/external/upload?name=doc.txt"), {
      method: "POST",
      headers: { Authorization: `Bearer ${imageOnlyToken}`, "Content-Type": "text/plain" },
      body: "blocked"
    });
    expect(extUpBlocked.status).toBe(403);

    const davBlocked = await SELF.fetch(testUrl("/dav"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", imageOnlyToken, { Depth: "0" })
    });
    expect(davBlocked.status).toBe(403);

    // Read-only WebDAV token allowed on PROPFIND/GET, blocked on PUT/MKCOL and upload APIs
    const { token: davReadOnly } = await createApiToken({
      name: "Rclone ReadOnly",
      scope: "none",
      webdav_access: "read"
    });

    const propfindOk = await SELF.fetch(testUrl("/dav"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", davReadOnly, { Depth: "0" })
    });
    expect(propfindOk.status).toBe(207);

    const davWriteBlocked = await SELF.fetch(testUrl("/dav/readonly-fail.txt"), {
      method: "PUT",
      headers: basicAuthHeaders("drive", davReadOnly),
      body: "nope"
    });
    expect(davWriteBlocked.status).toBe(403);
  });

  it("jails tokens to default_folder_id and enforces revoke & secret rotation immediately", async () => {
    const allowedRoot = await seedFolder(env.DB, { name: "AllowedRoot", imageHost: true });
    const otherImgRoot = await seedFolder(env.DB, { name: "OtherImages", imageHost: true });
    await seedFile(env.DB, { parentId: allowedRoot.id, name: "inside.txt", content: "inside" });
    await seedFile(env.DB, { parentId: otherImgRoot.id, name: "outside.txt", content: "outside" });

    const created = await createApiToken({
      name: "Jailed Token",
      scope: "image",
      webdav_access: "readwrite",
      default_folder_id: allowedRoot.id
    });
    const tokenId = created.record.id;
    let secret = created.token;

    // Cross-folder upload to otherImgRoot must be rejected with 403
    const crossUpload = await SELF.fetch(testUrl(`/api/image/${otherImgRoot.id}?name=escape.png`), {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "image/png" },
      body: TINY_PNG_BYTES
    });
    expect(crossUpload.status).toBe(403);

    // WebDAV root "/" for jailed token only exposes files inside allowedRoot
    const propfindRes = await SELF.fetch(testUrl("/dav/"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", secret, { Depth: "1" })
    });
    expect(propfindRes.status).toBe(207);
    const propXml = await propfindRes.text();
    expect(propXml).toContain("inside.txt");
    expect(propXml).not.toContain("outside.txt");

    // Revoking token immediately blocks access
    const revokeRes = await SELF.fetch(testUrl(`/api/tokens/${tokenId}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ status: "revoked" })
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await SELF.fetch(testUrl("/dav/"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", secret, { Depth: "0" })
    });
    expect(afterRevoke.status).toBe(401);

    // Rotating token reactivates with a new secret while old secret stays invalid
    const rotateRes = await SELF.fetch(testUrl(`/api/tokens/${tokenId}/rotate`), {
      method: "POST",
      headers: adminHeaders()
    });
    expect(rotateRes.status).toBe(200);
    const rotated = await rotateRes.json();
    expect(rotated.token).not.toBe(secret);

    const oldSecretTry = await SELF.fetch(testUrl("/dav/"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", secret, { Depth: "0" })
    });
    expect(oldSecretTry.status).toBe(401);

    secret = rotated.token;
    const newSecretTry = await SELF.fetch(testUrl("/dav/"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", secret, { Depth: "0" })
    });
    expect(newSecretTry.status).toBe(207);
  });

  it("enforces UTC daily upload count and byte quotas and resets counters across UTC days", async () => {
    const folder = await seedFolder(env.DB, { name: "Uploads" });
    const { token, record } = await createApiToken({
      name: "Quota Limited",
      scope: "all",
      default_folder_id: folder.id,
      daily_max_count: 2,
      daily_max_bytes: 1024
    });

    const uploadWithToken = (name, sizeBytes) =>
      SELF.fetch(testUrl(`/api/external/upload?name=${encodeURIComponent(name)}`), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream"
        },
        body: new Uint8Array(sizeBytes).fill(0x61)
      });

    // 1st upload: 600 B -> ok (count 1/2, bytes 600/1024)
    expect((await uploadWithToken("part1.bin", 600)).status).toBe(201);

    // Oversized 2nd upload: 500 B -> exceeds 1024 B daily byte quota -> 429
    expect((await uploadWithToken("too-big.bin", 500)).status).toBe(429);

    // Fitting 2nd upload: 400 B -> ok (count 2/2, bytes 1000/1024)
    expect((await uploadWithToken("part2.bin", 400)).status).toBe(201);

    // 3rd upload: 10 B -> exceeds daily_max_count (2) -> 429
    expect((await uploadWithToken("part3.bin", 10)).status).toBe(429);

    // Simulate rollover from a previous UTC date while preserving lifetime totals
    await env.DB.prepare("UPDATE api_tokens SET daily_date = '2020-01-01' WHERE id = ?1")
      .bind(record.id)
      .run();

    expect((await uploadWithToken("next-day.bin", 300)).status).toBe(201);

    const listTokensRes = await SELF.fetch(testUrl("/api/tokens"), { headers: adminHeaders() });
    const { tokens } = await listTokensRes.json();
    const updated = tokens.find((t) => t.id === record.id);
    expect(updated.daily_upload_count).toBe(1);
    expect(updated.daily_bytes).toBe(300);
    expect(updated.upload_count).toBe(3);
    expect(updated.total_bytes).toBe(1300);
  });

  // Known Audit Defect [02-audit §1.3]: Non-PUT WebDAV requests never update api_tokens.last_used_at
  it.fails("updates api_tokens.last_used_at when used for read/MKCOL WebDAV operations", async () => {
    const { token, record } = await createApiToken({
      name: "WebDAV Audit Token",
      scope: "none",
      webdav_access: "readwrite"
    });

    const mkcolRes = await SELF.fetch(testUrl("/dav/NewDir"), {
      method: "MKCOL",
      headers: basicAuthHeaders("drive", token)
    });
    expect(mkcolRes.status).toBe(201);

    const row = await env.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?1")
      .bind(record.id)
      .first();
    expect(row.last_used_at).not.toBeNull();
  });
});
