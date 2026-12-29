import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/worker.js";
import {
  TEST_ADMIN_TOKEN,
  TEST_ORIGIN,
  TINY_PNG_BYTES,
  adminHeaders,
  basicAuthHeaders,
  createApiToken,
  readResponseText,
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

  it("issues signed HttpOnly session cookies, enforces CSRF origin checks on Cookie mutations, and supports global revoke-all", async () => {
    // 1. Wrong secret on POST /api/session -> 401 without Set-Cookie
    const badLogin = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: "wrong-admin-secret" })
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.headers.get("Set-Cookie")).toBeNull();

    // 2. Non-persistent login omits Max-Age; persistent (remember: true) sets 30-day Max-Age + HttpOnly + SameSite=Lax + Secure
    const sessionLogin = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN, remember: false })
    });
    expect(sessionLogin.status).toBe(200);
    const sessionSetCookie = sessionLogin.headers.get("Set-Cookie");
    expect(sessionSetCookie).toContain("tcd_session=v1.1.");
    expect(sessionSetCookie).toContain("HttpOnly");
    expect(sessionSetCookie).toContain("SameSite=Lax");
    expect(sessionSetCookie).toContain("Secure");
    expect(sessionSetCookie).not.toContain("Max-Age=");

    const rememberLogin = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN, remember: true })
    });
    expect(rememberLogin.status).toBe(200);
    expect(await rememberLogin.json()).toMatchObject({
      ok: true,
      auth_mode: "cookie",
      principal: "admin",
      persistent: true
    });
    const rememberSetCookie = rememberLogin.headers.get("Set-Cookie");
    expect(rememberSetCookie).toContain("Max-Age=2592000");
    const cookiePair = rememberSetCookie.split(";")[0];

    // 3. Cookie authenticates GET /api/session, GET /api/entries, and Range media streaming without Authorization header
    const checkSession = await SELF.fetch(testUrl("/api/session"), {
      headers: { Cookie: cookiePair }
    });
    expect(checkSession.status).toBe(200);
    expect(await checkSession.json()).toEqual({
      ok: true,
      auth_mode: "cookie",
      principal: "admin"
    });

    const media = await seedFile(env.DB, {
      name: "clip.mp4",
      mime: "video/mp4",
      content: "0123456789abcdef"
    });
    const rangeMedia = await SELF.fetch(testUrl(`/api/entries/${media.id}/download?preview=1`), {
      headers: { Cookie: cookiePair, Range: "bytes=0-3" }
    });
    expect(rangeMedia.status).toBe(206);
    expect(rangeMedia.headers.get("Vary")).toContain("Cookie");
    expect(await readResponseText(rangeMedia)).toBe("0123");

    // Cross-site forced GET download via SameSite=Lax top-level navigation is blocked by Sec-Fetch-Site
    const crossSiteGet = await SELF.fetch(testUrl(`/api/entries/${media.id}/download`), {
      headers: { Cookie: cookiePair, "Sec-Fetch-Site": "cross-site" }
    });
    expect(crossSiteGet.status).toBe(403);

    // 4. Cookie state-changing requests enforce strict same-origin CSRF checks
    const csrfNoOrigin = await SELF.fetch(testUrl("/api/folders"), {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "CsrfBlockedNoOrigin" })
    });
    expect(csrfNoOrigin.status).toBe(403);

    const csrfEvilOrigin = await SELF.fetch(testUrl("/api/folders"), {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ name: "CsrfBlockedEvil" })
    });
    expect(csrfEvilOrigin.status).toBe(403);

    const sameOriginMutation = await SELF.fetch(testUrl("/api/folders"), {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: TEST_ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ name: "CookieCreatedDir" })
    });
    expect(sameOriginMutation.status).toBe(201);

    // Explicit bad Bearer header must NOT fall back to valid Cookie
    const explicitBadBearer = await SELF.fetch(testUrl("/api/entries"), {
      headers: { Authorization: "Bearer invalid-token", Cookie: cookiePair }
    });
    expect(explicitBadBearer.status).toBe(401);

    // Tampered signature is rejected with 401
    const tamperedCookie = cookiePair.slice(0, -2) + (cookiePair.endsWith("AA") ? "BB" : "AA");
    const tamperedRes = await SELF.fetch(testUrl("/api/entries"), {
      headers: { Cookie: tamperedCookie }
    });
    expect(tamperedRes.status).toBe(401);

    // 5. POST /api/session/revoke-all bumps session_version, invalidating old cookies while keeping Bearer clients working
    const secondLogin = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN, remember: true })
    });
    const secondCookie = secondLogin.headers.get("Set-Cookie").split(";")[0];

    const revokeRes = await SELF.fetch(testUrl("/api/session/revoke-all"), {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: TEST_ORIGIN,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ keep_current: true, remember: true })
    });
    expect(revokeRes.status).toBe(200);
    const freshAfterRevokeCookie = revokeRes.headers.get("Set-Cookie").split(";")[0];
    expect(freshAfterRevokeCookie).toContain("tcd_session=v1.2.");

    // Both v1.1 cookies are now rejected immediately, while kept v1.2 cookie and Bearer ADMIN_TOKEN remain valid
    expect(
      (await SELF.fetch(testUrl("/api/session"), { headers: { Cookie: cookiePair } })).status
    ).toBe(401);
    expect(
      (await SELF.fetch(testUrl("/api/session"), { headers: { Cookie: secondCookie } })).status
    ).toBe(401);
    expect(
      (await SELF.fetch(testUrl("/api/session"), { headers: { Cookie: freshAfterRevokeCookie } })).status
    ).toBe(200);
    expect(
      (await SELF.fetch(testUrl("/api/session"), { headers: adminHeaders() })).status
    ).toBe(200);

    // 6. DELETE /api/session clears cookie with Max-Age=0
    const logoutRes = await SELF.fetch(testUrl("/api/session"), {
      method: "DELETE",
      headers: { Cookie: freshAfterRevokeCookie, Origin: TEST_ORIGIN }
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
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

  it("supports Cookie-only Range media streaming, ETag 304 cover revalidation, and forbids sessionStorage token writes in frontend assets", async () => {
    // 1. Frontend assets serve remember-session / revoke-all UI and never write secrets into sessionStorage/localStorage
    const adminHtmlRes = await env.ASSETS.fetch(testUrl("/admin"));
    expect(adminHtmlRes.status).toBe(200);
    const adminHtml = await adminHtmlRes.text();
    expect(adminHtml).toContain('id="remember-session"');
    expect(adminHtml).toContain('id="revoke-all-sessions"');

    for (const jsPath of ["/app.js", "/modules/admin-context.js", "/modules/deep-link.js", "/html-preview.js"]) {
      const assetRes = await env.ASSETS.fetch(testUrl(jsPath));
      expect(assetRes.status).toBe(200);
      const src = await assetRes.text();
      expect(src).not.toContain('setItem("cloud-drive-token"');
      expect(src).not.toContain("setItem('cloud-drive-token'");
    }

    // 2. Mint HttpOnly session cookie and seed a video + image
    const loginRes = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN, remember: true })
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = loginRes.headers.get("Set-Cookie").split(";")[0];

    const videoFile = await seedFile(env.DB, {
      name: "demo.mp4",
      mime: "video/mp4",
      content: "0123456789ABCDEF"
    });
    const imageFile = await seedFile(env.DB, {
      name: "cover.png",
      mime: "image/png",
      content: TINY_PNG_BYTES
    });

    // 3. Native <video src="/api/entries/:id/download?preview=1"> Range streaming via Cookie alone
    const rangeRes = await SELF.fetch(testUrl(`/api/entries/${videoFile.id}/download?preview=1`), {
      headers: {
        Cookie: cookiePair,
        Range: "bytes=4-9",
        "Sec-Fetch-Site": "same-origin"
      }
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(rangeRes.headers.get("Content-Disposition")).toContain("inline;");
    expect(rangeRes.headers.get("Content-Range")).toBe("bytes 4-9/16");
    expect(await readResponseText(rangeRes)).toBe("456789");

    // 4. Lazy cover fetch on /api/entries/:id/preview via Cookie supports ETag -> 304 Not Modified
    const coverFirst = await SELF.fetch(testUrl(`/api/entries/${imageFile.id}/preview`), {
      headers: { Cookie: cookiePair, "Sec-Fetch-Site": "same-origin" }
    });
    expect(coverFirst.status).toBe(200);
    const etag = coverFirst.headers.get("ETag");
    expect(etag).toBeTruthy();
    await coverFirst.arrayBuffer();

    const coverReval = await SELF.fetch(testUrl(`/api/entries/${imageFile.id}/preview`), {
      headers: {
        Cookie: cookiePair,
        "If-None-Match": etag,
        "Sec-Fetch-Site": "same-origin"
      }
    });
    expect(coverReval.status).toBe(304);
    expect((await coverReval.arrayBuffer()).byteLength).toBe(0);
  });

  it("issues revocable client_access device tokens with throttled last_used_at and blocks root admin endpoints", async () => {
    // 1. Issue a pure desktop/CLI device credential (client_access: true, scope: 'none', webdav_access: 'none')
    const { token: deviceToken, record } = await createApiToken({
      name: "Windows 主力台式机",
      client_access: true,
      scope: "none",
      webdav_access: "none"
    });
    expect(record.client_access).toBe(true);
    expect(record.scope).toBe("none");
    expect(record.webdav_access).toBe("none");
    expect(record.last_used_at).toBeNull();

    const deviceHeaders = (extra = {}) => ({
      Authorization: `Bearer ${deviceToken}`,
      ...extra
    });

    // 2. GET /api/session succeeds with principal='device' and initializes last_used_at
    const sessionRes = await SELF.fetch(testUrl("/api/session"), {
      headers: deviceHeaders()
    });
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({
      ok: true,
      auth_mode: "bearer",
      principal: "device",
      token_id: record.id,
      token_name: "Windows 主力台式机"
    });

    const afterFirstTouch = await env.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?1")
      .bind(record.id)
      .first();
    expect(afterFirstTouch.last_used_at).toBeTruthy();

    // 3. Throttled last_used_at: polling within 10 minutes does NOT overwrite last_used_at; >=10 minutes updates it
    const recentIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    await env.DB.prepare("UPDATE api_tokens SET last_used_at = ?1 WHERE id = ?2")
      .bind(recentIso, record.id)
      .run();
    worker.__resetTestCaches();

    const syncWithinWindow = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: deviceHeaders()
    });
    expect(syncWithinWindow.status).toBe(200);
    const unchangedRow = await env.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?1")
      .bind(record.id)
      .first();
    expect(unchangedRow.last_used_at).toBe(recentIso);

    const staleIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    await env.DB.prepare("UPDATE api_tokens SET last_used_at = ?1 WHERE id = ?2")
      .bind(staleIso, record.id)
      .run();
    worker.__resetTestCaches();

    const syncAfterWindow = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: deviceHeaders()
    });
    expect(syncAfterWindow.status).toBe(200);
    const refreshedRow = await env.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?1")
      .bind(record.id)
      .first();
    expect(refreshedRow.last_used_at).not.toBe(staleIso);

    // 4. Device token can create folders, register MTProto files (accounting upload stats), list entries, and manage shares
    const mkdirRes = await SELF.fetch(testUrl("/api/folders"), {
      method: "POST",
      headers: deviceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "DesktopMovies" })
    });
    expect(mkdirRes.status).toBe(201);
    const folder = await mkdirRes.json();

    const regRes = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: deviceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        parent: folder.id,
        name: "4k-clip.mkv",
        mime: "video/x-matroska",
        size: 104857600,
        storage_mode: "mtproto",
        telegram_chat_id: "-1009876543210",
        telegram_message_id: "77001"
      })
    });
    expect(regRes.status).toBe(201);
    const registered = await regRes.json();

    const usageRow = await env.DB.prepare("SELECT upload_count, total_bytes FROM api_tokens WHERE id = ?1")
      .bind(record.id)
      .first();
    expect(usageRow.upload_count).toBe(1);
    expect(usageRow.total_bytes).toBe(104857600);

    const patchRes = await SELF.fetch(testUrl(`/api/entries/${registered.id}`), {
      method: "PATCH",
      headers: deviceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ share: true, duration: 3600 })
    });
    expect(patchRes.status).toBe(200);

    const linksRes = await SELF.fetch(testUrl("/api/links"), { headers: deviceHeaders() });
    expect(linksRes.status).toBe(200);

    // 5. Strict privilege isolation: device token CANNOT mint a web session cookie, touch /api/tokens*, PUT /api/config, or revoke-all
    const cookieEscalation = await SELF.fetch(testUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: deviceToken })
    });
    expect(cookieEscalation.status).toBe(401);

    for (const [method, path, body] of [
      ["GET", "/api/tokens", undefined],
      ["POST", "/api/tokens", { name: "Rogue", client_access: true }],
      ["PATCH", `/api/tokens/${record.id}`, { name: "RenamedBySelf" }],
      ["POST", `/api/tokens/${record.id}/rotate`, undefined],
      ["DELETE", `/api/tokens/${record.id}`, undefined],
      ["PUT", "/api/config", { title: "Hacked", description: "", maxUploadMiB: 20 }],
      ["POST", "/api/session/revoke-all", {}]
    ]) {
      const forbiddenRes = await SELF.fetch(testUrl(path), {
        method,
        headers: deviceHeaders(body ? { "Content-Type": "application/json" } : {}),
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      expect(forbiddenRes.status).toBe(403);
      const errBody = await forbiddenRes.json();
      expect(errBody.code).toBe("ROOT_ADMIN_REQUIRED");
    }

    // Orthogonal capabilities remain closed when scope='none' and webdav_access='none'
    const imgBlocked = await SELF.fetch(testUrl("/api/image?name=no.png"), {
      method: "POST",
      headers: deviceHeaders({ "Content-Type": "image/png" }),
      body: TINY_PNG_BYTES
    });
    expect(imgBlocked.status).toBe(403);

    const davBlocked = await SELF.fetch(testUrl("/dav"), {
      method: "PROPFIND",
      headers: basicAuthHeaders("drive", deviceToken, { Depth: "0" })
    });
    expect(davBlocked.status).toBe(403);

    // 6. Independent device revocation immediately cuts off sync access without affecting root ADMIN_TOKEN
    const revokeRes = await SELF.fetch(testUrl(`/api/tokens/${record.id}`), {
      method: "PATCH",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ status: "revoked" })
    });
    expect(revokeRes.status).toBe(200);

    const syncAfterRevoke = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: deviceHeaders()
    });
    expect(syncAfterRevoke.status).toBe(401);

    const rootStillOk = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: adminHeaders()
    });
    expect(rootStillOk.status).toBe(200);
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
