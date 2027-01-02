import { describe, expect, it } from "vitest";
import {
  decodeTrackText,
  extractEmbeddedAudioLyrics,
  findActiveLyricIndex,
  findActiveSubtitleCues,
  matchSidecarTracks,
  parseLyrics,
  parseSubtitles
} from "../../web/public/js/media/media-tracks.js";

function encodeLatin1Bytes(bytes) {
  return new Uint8Array(bytes);
}

function buildID3v23WithUSLT({ enc = 3, lang = "chi", desc = "", lyricBytes }) {
  const term = (enc === 1 || enc === 2) ? [0, 0] : [0];
  const descBytes = desc ? [...new TextEncoder().encode(desc), ...term] : term;
  const langBytes = [...new TextEncoder().encode(lang.slice(0, 3).padEnd(3, " "))];
  const framePayload = new Uint8Array([enc, ...langBytes, ...descBytes, ...lyricBytes]);
  const fSize = framePayload.length;

  const frameHeader = new Uint8Array([
    0x55, 0x53, 0x4c, 0x54, // "USLT"
    (fSize >>> 24) & 0xff,
    (fSize >>> 16) & 0xff,
    (fSize >>> 8) & 0xff,
    fSize & 0xff,
    0x00, 0x00
  ]);

  const totalFrameLen = frameHeader.length + framePayload.length;
  const synchsafe = [
    (totalFrameLen >>> 21) & 0x7f,
    (totalFrameLen >>> 14) & 0x7f,
    (totalFrameLen >>> 7) & 0x7f,
    totalFrameLen & 0x7f
  ];
  const id3Header = new Uint8Array([
    0x49, 0x44, 0x33, // "ID3"
    0x03, 0x00,       // v2.3.0
    0x00,
    ...synchsafe
  ]);

  const out = new Uint8Array(id3Header.length + totalFrameLen + 32);
  out.set(id3Header, 0);
  out.set(frameHeader, id3Header.length);
  out.set(framePayload, id3Header.length + frameHeader.length);
  return out;
}

function buildFLACWithLyrics(commentText) {
  const vendor = new TextEncoder().encode("tcd");
  const comment = new TextEncoder().encode(commentText);
  const blockLen = 4 + vendor.length + 4 + 4 + comment.length;
  const out = new Uint8Array(4 + 4 + blockLen);
  // "fLaC"
  out.set([0x66, 0x4c, 0x61, 0x43], 0);
  // Last-metadata-block flag (0x80) | VORBIS_COMMENT (4)
  out[4] = 0x84;
  out[5] = (blockLen >>> 16) & 0xff;
  out[6] = (blockLen >>> 8) & 0xff;
  out[7] = blockLen & 0xff;

  const dv = new DataView(out.buffer);
  let p = 8;
  dv.setUint32(p, vendor.length, true);
  p += 4;
  out.set(vendor, p);
  p += vendor.length;
  dv.setUint32(p, 1, true);
  p += 4;
  dv.setUint32(p, comment.length, true);
  p += 4;
  out.set(comment, p);
  return out;
}

describe("Lyrics, Lightweight Subtitles, Encoding Self-Healing & Sidecar Matching", () => {
  it("auto-decodes GB18030, UTF-16LE BOM, and UTF-8 track payloads without mojibake", () => {
    // "七里香" in GB18030/GBK: C6 DF C0 EF CF E3
    const gbkBytes = encodeLatin1Bytes([0xc6, 0xdf, 0xc0, 0xef, 0xcf, 0xe3]);
    const gbkRes = decodeTrackText(gbkBytes);
    expect(gbkRes.text).toBe("七里香");
    expect(gbkRes.encoding).toBe("gb18030");

    // UTF-16LE BOM + "晴天\r\n第二行"
    const utf16Sample = "晴天\r\n第二行";
    const u16 = new Uint8Array(2 + utf16Sample.length * 2);
    u16[0] = 0xff;
    u16[1] = 0xfe;
    for (let i = 0; i < utf16Sample.length; i += 1) {
      const code = utf16Sample.charCodeAt(i);
      u16[2 + i * 2] = code & 0xff;
      u16[2 + i * 2 + 1] = code >>> 8;
    }
    const u16Res = decodeTrackText(u16);
    expect(u16Res.text).toBe("晴天\n第二行");
    expect(u16Res.encoding).toBe("utf-16le");
  });

  it("parses LRC multi-timestamps, merges bilingual same-timestamp lines, strips word tags, and respects instrumental breaks", () => {
    const sampleLrc = [
      "[ti:Fly Me to the Moon]",
      "[ar:Bart Howard]",
      "[offset:500]",
      "[00:10.50]Fly me to the moon",
      "[00:10.50]带我飞向月球",
      "[00:15.00][00:45.00]<00:15.00>Let <00:15.40>me <00:15.80>play among the stars",
      "[00:22.50]",
      "[00:30.00]In other words, hold my hand"
    ].join("\n");

    const parsed = parseLyrics(sampleLrc);
    expect(parsed.synced).toBe(true);
    expect(parsed.meta.ti).toBe("Fly Me to the Moon");
    expect(parsed.cues).toHaveLength(4);

    // [offset:500] shifts 10.50s -> 10.00s, and merges bilingual lines
    expect(parsed.cues[0]).toEqual({
      time: 10,
      endTime: null,
      primary: "Fly me to the moon",
      secondary: "带我飞向月球"
    });

    // Multi-timestamp expanded & inline `<mm:ss.xx>` karaoke tags stripped cleanly
    expect(parsed.cues[1].time).toBe(14.5);
    expect(parsed.cues[1].primary).toBe("Let me play among the stars");
    expect(parsed.cues[1].endTime).toBe(22); // empty [00:22.50] minus 0.5s offset = 22s

    expect(parsed.cues[3].time).toBe(44.5);
    expect(parsed.cues[3].primary).toBe("Let me play among the stars");

    expect(findActiveLyricIndex(parsed.cues, 9.9)).toBe(-1);
    expect(findActiveLyricIndex(parsed.cues, 10.2)).toBe(0);
    expect(findActiveLyricIndex(parsed.cues, 18.0, 0)).toBe(1);
    // During instrumental rest [22.0, 29.5), active index dims to -1
    expect(findActiveLyricIndex(parsed.cues, 24.0, 1)).toBe(-1);
    expect(findActiveLyricIndex(parsed.cues, 30.0)).toBe(2);
  });

  it("extracts embedded lyrics from FLAC VORBIS_COMMENT and legacy GBK-in-ISO8859-1 MP3 ID3v2 USLT frames", () => {
    const flacBuf = buildFLACWithLyrics("LYRICS=[00:01.00]窗外的麻雀\n[00:04.50]在电线杆上多嘴");
    const flacRes = extractEmbeddedAudioLyrics(flacBuf);
    expect(flacRes.lyrics).toContain("[00:01.00]窗外的麻雀");

    // Simulate legacy Chinese MP3 tagger writing GBK bytes ("最后一页" = D7 EE BA F3 D2 BB D2 B3) with enc=0
    const gbkLyric = new Uint8Array([
      ...new TextEncoder().encode("[00:05.00]"),
      0xd7, 0xee, 0xba, 0xf3, 0xd2, 0xbb, 0xd2, 0xb3
    ]);
    const mp3Buf = buildID3v23WithUSLT({ enc: 0, lyricBytes: gbkLyric });
    const mp3Res = extractEmbeddedAudioLyrics(mp3Buf);
    expect(mp3Res.lyrics).toBe("[00:05.00]最后一页");
  });

  it("parses SRT/VTT & neutralizes XSS payloads into pure text tokens while preserving literal angle brackets", () => {
    const maliciousSrt = [
      "1",
      "00:00:01,000 --> 00:00:04,500",
      "<script>window.__pwned = true</script><i>Hello</i> &amp; <img src=x onerror=alert(1)><b>World</b>",
      "第二行：<未知信号> <3",
      "",
      "2",
      "00:00:05,000 --> 00:00:08,000",
      "{\\an8}顶部注释文本"
    ].join("\n");

    const tl = parseSubtitles(maliciousSrt, "demo.srt");
    expect(tl.format).toBe("srt");
    expect(tl.cues).toHaveLength(2);

    expect(tl.cues[0].plainText).toBe("Hello & World\n第二行：<未知信号> <3");
    expect(tl.cues[0].lines[0]).toEqual([
      { text: "Hello", italic: true },
      { text: " & " },
      { text: "World", bold: true }
    ]);
    expect(tl.cues[0].lines[1]).toEqual([{ text: "第二行：<未知信号> <3" }]);
    expect(tl.cues[1].align).toBe(8);
  });

  it("parses lightweight ASS dialogues, preserves \\an8 top annotations alongside \\an2 dialogues, strips \\p1 drawings, and deduplicates multi-layer shadows", () => {
    const sampleAss = [
      "[Script Info]",
      "ScriptType: v4.00+",
      "PlayResX: 1920",
      "PlayResY: 1080",
      "",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, Alignment, Bold, Italic",
      "Style: Default,SimHei,56,&H00FFFFFF,2,0,0",
      "Style: TopNote,SimHei,42,&H0000FFFF,8,-1,0",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      // Multi-layer shadow duplicate at exact same timestamp
      "Dialogue: 0,0:00:02.00,0:00:06.00,Default,,0,0,0,,{\\blur3}你好，世界！\\N{\\i1}Hello, world!{\\i0}",
      "Dialogue: 1,0:00:02.00,0:00:06.00,Default,,0,0,0,,你好，世界！\\N{\\i1}Hello, world!{\\i0}",
      // Overlapping top-screen annotation
      "Dialogue: 0,0:00:01.00,0:00:10.00,TopNote,,0,0,0,,术语注释：量子纠缠",
      // Vector drawing cue that must be completely discarded so coordinates never leak onto screen
      "Dialogue: 0,0:00:02.00,0:00:06.00,Default,,0,0,0,,{\\an7\\pos(100,100)\\p1}m 0 0 l 120 0 120 80 0 80{\\p0}"
    ].join("\n");

    const tl = parseSubtitles(sampleAss, "episode01.ass");
    expect(tl.format).toBe("ass");
    // Shadow duplicate merged & pure vector drawing discarded -> 2 clean cues
    expect(tl.cues).toHaveLength(2);

    const activeAt3s = findActiveSubtitleCues(tl, 3.5);
    expect(activeAt3s).toHaveLength(2);
    expect(activeAt3s[0].align).toBe(8);
    expect(activeAt3s[0].color).toBe("#ffff00");
    expect(activeAt3s[0].plainText).toBe("术语注释：量子纠缠");

    expect(activeAt3s[1].align).toBe(2);
    expect(activeAt3s[1].lines).toHaveLength(2);
    expect(activeAt3s[1].lines[0][0].text).toBe("你好，世界！");
    expect(activeAt3s[1].lines[1][0]).toEqual({ text: "Hello, world!", italic: true });
  });

  it("matches exact and language-suffixed sidecars without false positives on episode prefixes", () => {
    const folderItems = [
      { id: "v1", kind: "file", name: "01.mp4", size: 104857600 },
      { id: "s-bad1", kind: "file", name: "010.srt", size: 20480 },
      { id: "s-bad2", kind: "file", name: "01-op.srt", size: 20480 },
      { id: "s-exact", kind: "file", name: "01.srt", size: 32000 },
      { id: "s-bilingual", kind: "file", name: "01.双语.ass", size: 88000 },
      { id: "s-en", kind: "file", name: "01.en.vtt", size: 28000 },
      { id: "f-dir", kind: "folder", name: "01.srt", size: 0 }
    ];

    const tracks = matchSidecarTracks("01.mp4", "video", folderItems, {
      mediaId: "v1",
      preferredLang: "zh",
      buildUrl: (it) => `/api/entries/${it.id}/download`
    });

    expect(tracks.map((t) => t.id)).toEqual(["s-bilingual", "s-exact", "s-en"]);
    expect(tracks[0].label).toBe("双语");
    expect(tracks[0].format).toBe("ASS");
    expect(tracks[2].label).toBe("English");
  });
});
