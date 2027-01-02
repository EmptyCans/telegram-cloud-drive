import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  anonymizeDiagFileName,
  parseServerTimingHeader,
  scrubSensitiveString
} from "../../web/public/js/core/diagnostics.js";
import { adminHeaders, testUrl } from "./helpers/seed.js";

describe("Developer Diagnostics Mode — Auth-Gated Server-Timing & Sanitization", () => {
  it("parses W3C Server-Timing headers, redacts credentials, and anonymizes filenames", () => {
    const phases = parseServerTimingHeader(
      'auth;dur=1.4;desc="bearer", tg_path;dur=18.2;desc="MISS", d1;dur=3.6;desc="q=2", worker_total;dur=42.8'
    );
    expect(phases).toEqual([
      { name: "auth", dur_ms: 1.4, meta: "bearer" },
      { name: "tg_path", dur_ms: 18.2, meta: "MISS" },
      { name: "d1", dur_ms: 3.6, meta: "q=2" },
      { name: "worker_total", dur_ms: 42.8 }
    ]);

    const dirty =
      "GET https://api.telegram.org/file/bot123456:ABC-DEF_secret99/videos/v.mp4?sig=deadbeef&st=tok123 via socks5://alice:pass99@127.0.0.1:1080 Authorization: Bearer tcd_secret123";
    const cleaned = scrubSensitiveString(dirty);
    expect(cleaned).not.toContain("ABC-DEF_secret99");
    expect(cleaned).not.toContain("deadbeef");
    expect(cleaned).not.toContain("tok123");
    expect(cleaned).not.toContain("alice:pass99");
    expect(cleaned).not.toContain("tcd_secret123");

    const anonA = anonymizeDiagFileName("Private_Family_Video_2026.MP4", "salt1");
    const anonB = anonymizeDiagFileName("Private_Family_Video_2026.MP4", "salt1");
    expect(anonA).toBe(anonB);
    expect(anonA).toMatch(/^\[file_[0-9a-f]{6}\.mp4\]$/);
    expect(anonA).not.toContain("Family");
  });

  it("never leaks Server-Timing to unauthenticated callers or when diagnostics flag is off", async () => {
    // 1. Unauthenticated public endpoint with X-TCD-Debug: 1 -> NO Server-Timing
    const pubRes = await SELF.fetch(testUrl("/api/public-shares"), {
      headers: { "X-TCD-Debug": "1", Cookie: "tcd_diag=1" }
    });
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers.get("Server-Timing")).toBeNull();

    // 2. Failed 401 admin endpoint with X-TCD-Debug: 1 -> NO Server-Timing
    const unauthRes = await SELF.fetch(testUrl("/api/entries"), {
      headers: { Authorization: "Bearer wrong-secret-key", "X-TCD-Debug": "1" }
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("Server-Timing")).toBeNull();

    // 3. Authenticated admin endpoint WITHOUT diagnostics flag -> NO Server-Timing
    const normalRes = await SELF.fetch(testUrl("/api/entries"), {
      headers: adminHeaders()
    });
    expect(normalRes.status).toBe(200);
    expect(normalRes.headers.get("Server-Timing")).toBeNull();
  });

  it("emits phase Server-Timing for authenticated diagnostics requests without altering Vary, ETag, or Cache-Control", async () => {
    // Upload with X-TCD-Debug: 1
    const payload = new Uint8Array(512).fill(0x42);
    const upRes = await SELF.fetch(testUrl("/api/upload?name=diag_clip.mp4"), {
      method: "POST",
      headers: adminHeaders({
        "Content-Type": "video/mp4",
        "X-TCD-Debug": "1"
      }),
      body: payload
    });
    expect(upRes.status).toBe(201);
    const upTiming = upRes.headers.get("Server-Timing") || "";
    expect(upTiming).toContain("auth;dur=");
    expect(upTiming).toContain("tg_sendDocument;dur=");
    expect(upTiming).toContain("d1;dur=");
    expect(upTiming).toContain("worker_total;dur=");

    const created = await upRes.json();

    // Baseline media stream response WITHOUT diagnostics
    const baseDl = await SELF.fetch(testUrl(`/api/entries/${created.id}/download?preview=1`), {
      headers: adminHeaders({ Range: "bytes=0-127" })
    });
    expect([200, 206]).toContain(baseDl.status);
    expect(baseDl.headers.get("Server-Timing")).toBeNull();
    const baseVary = baseDl.headers.get("Vary");
    const baseEtag = baseDl.headers.get("ETag");
    const baseCacheControl = baseDl.headers.get("Cache-Control");

    // Media stream response WITH Cookie: tcd_diag=1 + admin auth
    const diagDl = await SELF.fetch(testUrl(`/api/entries/${created.id}/download?preview=1`), {
      headers: adminHeaders({
        Range: "bytes=0-127",
        Cookie: "tcd_diag=1"
      })
    });
    expect(diagDl.status).toBe(baseDl.status);
    const dlTiming = diagDl.headers.get("Server-Timing") || "";
    expect(dlTiming).toContain("auth;dur=");
    expect(dlTiming).toContain("tg_path;dur=");
    expect(dlTiming).toContain("tg_ttfb;dur=");
    expect(dlTiming).toContain("worker_total;dur=");

    // Cache headers MUST stay 100% identical so browser Range media cache is never fragmented
    expect(diagDl.headers.get("Vary")).toBe(baseVary);
    expect(diagDl.headers.get("ETag")).toBe(baseEtag);
    expect(diagDl.headers.get("Cache-Control")).toBe(baseCacheControl);
  });
});
