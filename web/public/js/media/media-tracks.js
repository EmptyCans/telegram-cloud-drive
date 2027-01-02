/**
 * Lightweight, zero-dependency lyrics (LRC / plain / embedded audio tags) and
 * subtitle (SRT / WebVTT / lightweight dialogue ASS/SSA) parser + sidecar matcher.
 *
 * Security contract: All parsed text is structured as plain data tokens so UI layers
 * render strictly via createTextNode / textContent (never innerHTML).
 */

export const MAX_LYRICS_BYTES = 1024 * 1024; // 1 MiB
export const MAX_LYRICS_LINES = 5000;
export const MAX_SUBTITLE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_SUBTITLE_CUES = 30000;

const VIDEO_SUBTITLE_EXTS = new Set(["srt", "vtt", "ass", "ssa"]);
const AUDIO_LYRICS_EXTS = new Set(["lrc", "txt"]);

const KNOWN_LANG_LABELS = new Map([
  ["zh", "中文"],
  ["zh-cn", "简体中文"],
  ["zh-hans", "简体中文"],
  ["chs", "简体中文"],
  ["sc", "简体中文"],
  ["cn", "简体中文"],
  ["简", "简体中文"],
  ["简中", "简体中文"],
  ["简体", "简体中文"],
  ["zh-tw", "繁體中文"],
  ["zh-hk", "繁體中文"],
  ["zh-hant", "繁體中文"],
  ["cht", "繁體中文"],
  ["tc", "繁體中文"],
  ["tw", "繁體中文"],
  ["hk", "繁體中文"],
  ["繁", "繁體中文"],
  ["繁中", "繁體中文"],
  ["繁体", "繁體中文"],
  ["繁體", "繁體中文"],
  ["双语", "双语"],
  ["中英", "中英双语"],
  ["中日", "中日双语"],
  ["简英", "简英双语"],
  ["繁英", "繁英双语"],
  ["bilingual", "双语"],
  ["en", "English"],
  ["eng", "English"],
  ["en-us", "English"],
  ["en-gb", "English"],
  ["ja", "日本語"],
  ["jp", "日本語"],
  ["jpn", "日本語"],
  ["ko", "한국어"],
  ["kr", "한국어"],
  ["kor", "한국어"],
  ["ru", "Русский"],
  ["fr", "Français"],
  ["de", "Deutsch"],
  ["es", "Español"],
  ["default", "默认"],
  ["forced", "强制"]
]);

/**
 * Decodes raw bytes (ArrayBuffer / Uint8Array) or string into normalized UTF-8 text,
 * auto-detecting UTF-16LE/BE BOMs, strict UTF-8, and GB18030/GBK legacy Chinese files.
 */
export function decodeTrackText(input) {
  if (typeof input === "string") {
    return {
      text: input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"),
      encoding: "utf-8"
    };
  }
  const bytes = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(0));
  if (bytes.byteLength === 0) {
    return { text: "", encoding: "utf-8" };
  }

  let text = "";
  let encoding = "utf-8";

  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = new TextDecoder("utf-16le").decode(bytes.subarray(2));
    encoding = "utf-16le";
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    text = new TextDecoder("utf-16be").decode(bytes.subarray(2));
    encoding = "utf-16be";
  } else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = new TextDecoder("utf-8").decode(bytes.subarray(3));
    encoding = "utf-8";
  } else if (looksLikeUtf16WithoutBom(bytes)) {
    const leZeros = countZeroAtParity(bytes, 1);
    const beZeros = countZeroAtParity(bytes, 0);
    encoding = leZeros >= beZeros ? "utf-16le" : "utf-16be";
    text = new TextDecoder(encoding).decode(bytes);
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      encoding = "utf-8";
    } catch {
      let decodedLegacy = false;
      for (const enc of ["gb18030", "gbk"]) {
        try {
          text = new TextDecoder(enc, { fatal: true }).decode(bytes);
          encoding = "gb18030";
          decodedLegacy = true;
          break;
        } catch {}
      }
      if (!decodedLegacy) {
        text = new TextDecoder("utf-8").decode(bytes);
        encoding = "utf-8";
      }
    }
  }

  return {
    text: text.replace(/^\uFEFF/, "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n"),
    encoding
  };
}

function countZeroAtParity(bytes, parity) {
  const limit = Math.min(bytes.length, 256);
  let zeros = 0;
  for (let i = parity; i < limit; i += 2) {
    if (bytes[i] === 0) zeros += 1;
  }
  return zeros;
}

function looksLikeUtf16WithoutBom(bytes) {
  const sample = Math.min(bytes.length, 256);
  if (sample < 16) return false;
  const pairs = Math.floor(sample / 2);
  const evenZeros = countZeroAtParity(bytes, 0);
  const oddZeros = countZeroAtParity(bytes, 1);
  return (oddZeros >= pairs * 0.4 && evenZeros <= 1) || (evenZeros >= pairs * 0.4 && oddZeros <= 1);
}

export function splitFileStem(fileName) {
  const raw = String(fileName || "").trim();
  const dot = raw.lastIndexOf(".");
  if (dot <= 0 || dot === raw.length - 1) {
    return { stem: raw, ext: "" };
  }
  return {
    stem: raw.slice(0, dot),
    ext: raw.slice(dot + 1).toLowerCase()
  };
}

function parseSuffixTag(rawRest, sep) {
  const tag = rawRest.trim();
  if (!tag) return { matched: false };
  const lower = tag.toLowerCase();
  if (KNOWN_LANG_LABELS.has(lower)) {
    return { matched: true, lang: lower, label: KNOWN_LANG_LABELS.get(lower) };
  }
  // If separated by "_", "-", only accept recognized language/subtitle tags to prevent
  // matching unrelated files like "01-intro.mp4" vs "01-outro.srt" or "song.mp3" vs "song-remix.lrc".
  if (sep !== ".") {
    const tokens = lower.split(/[._-]+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((t) => KNOWN_LANG_LABELS.has(t))) {
      const labels = tokens.map((t) => KNOWN_LANG_LABELS.get(t));
      return { matched: true, lang: tokens[0], label: [...new Set(labels)].join(" · ") };
    }
    return { matched: false };
  }
  // With "." separator (e.g. "Movie.chs&eng.ass", "Movie.commentary.vtt"), accept compact
  // descriptive suffixes (<= 24 chars), while rejecting pure numeric suffixes that look like episode numbers.
  if (tag.length <= 24 && !/^\d+$/.test(tag)) {
    const tokens = lower.split(/[._&+-]+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((t) => KNOWN_LANG_LABELS.has(t))) {
      const labels = tokens.map((t) => KNOWN_LANG_LABELS.get(t));
      return { matched: true, lang: tokens[0], label: [...new Set(labels)].join(" · ") };
    }
    return { matched: true, lang: lower, label: tag };
  }
  return { matched: false };
}

/**
 * Matches same-folder sidecar subtitle or lyrics files for a media item.
 * Never matches folders, the media item itself, or oversized files.
 */
export function matchSidecarTracks(mediaName, kind, entries, {
  mediaId = "",
  preferredLang = "zh",
  buildUrl = null
} = {}) {
  const { stem: mediaStem } = splitFileStem(mediaName);
  if (!mediaStem || !Array.isArray(entries) || !entries.length) return [];
  const allowedExts = kind === "video" ? VIDEO_SUBTITLE_EXTS : (kind === "audio" ? AUDIO_LYRICS_EXTS : null);
  if (!allowedExts) return [];

  const maxBytes = kind === "video" ? MAX_SUBTITLE_BYTES : MAX_LYRICS_BYTES;
  const stemLower = mediaStem.toLowerCase();
  const matched = [];

  for (const item of entries) {
    if (!item || item.kind === "folder") continue;
    if (mediaId && item.id === mediaId) continue;
    if (Number.isFinite(item.size) && item.size > maxBytes) continue;
    if (Number(item.size) === 0) continue;

    const { stem: candStem, ext } = splitFileStem(item.name);
    if (!candStem || !allowedExts.has(ext)) continue;

    const candLower = candStem.toLowerCase();
    let exact = false;
    let lang = "";
    let label = "";

    if (candLower === stemLower) {
      exact = true;
      label = "";
    } else if (candLower.length > stemLower.length + 1 && candLower.startsWith(stemLower)) {
      const sep = candStem[mediaStem.length];
      if (sep === "." || sep === "_" || sep === "-") {
        const rest = candStem.slice(mediaStem.length + 1);
        const parsed = parseSuffixTag(rest, sep);
        if (!parsed.matched) continue;
        lang = parsed.lang || "";
        label = parsed.label || rest;
      } else {
        continue;
      }
    } else {
      continue;
    }

    const url = typeof buildUrl === "function" ? buildUrl(item) : "";
    if (typeof buildUrl === "function" && !url) continue;

    matched.push({
      id: item.id || "",
      name: item.name,
      ext,
      format: ext.toUpperCase(),
      exact,
      lang,
      label,
      size: Number(item.size) || 0,
      url
    });
  }

  const extRank = (ext) => {
    if (kind === "audio") return ext === "lrc" ? 0 : 1;
    if (ext === "ass" || ext === "ssa") return 0;
    if (ext === "vtt") return 1;
    return 2;
  };
  const prefPrefix = String(preferredLang || "zh").toLowerCase().slice(0, 2);
  const langScore = (t) => {
    if (t.lang.includes("双语") || t.label.includes("双语")) return 0;
    if (prefPrefix === "zh" && /^(zh|chs|cht|sc|tc|cn|tw|hk|简|繁)/.test(t.lang)) return 1;
    if (t.lang.startsWith(prefPrefix)) return 1;
    if (t.exact) return 2;
    return 3;
  };

  matched.sort((a, b) => {
    if (kind === "audio" && a.exact !== b.exact) return a.exact ? -1 : 1;
    const er = extRank(a.ext) - extRank(b.ext);
    if (kind === "audio" && er !== 0) return er;
    const ls = langScore(a) - langScore(b);
    if (ls !== 0) return ls;
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (er !== 0) return er;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return matched;
}

// ============================================================================
// Lyrics Parser (Standard LRC, Compressed Multi-Timestamp, Bilingual Merge, Plain)
// ============================================================================

const LRC_TIME_TAG_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_INLINE_WORD_TAG_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;
const LRC_META_TAG_RE = /^\[\s*(ti|ar|al|au|by|offset|length|re|ve|tool)\s*:([^\]]*)\]\s*$/i;

function parseLrcFraction(fracStr) {
  if (!fracStr) return 0;
  if (fracStr.length === 1) return Number(fracStr) / 10;
  if (fracStr.length === 2) return Number(fracStr) / 100;
  return Number(fracStr) / 1000;
}

/**
 * Parses LRC or plain-text lyrics into `{ synced, offsetSec, meta, cues }`.
 * Adjacent lines sharing the same timestamp (<= 25ms) are merged into `{ primary, secondary }`
 * so bilingual lyrics display together instead of flickering past line 1 in 0ms.
 */
export function parseLyrics(rawInput) {
  const { text, encoding } = decodeTrackText(rawInput);
  if (!text.trim()) {
    return { synced: false, offsetSec: 0, encoding, meta: {}, cues: [] };
  }

  const rawLines = text.split("\n");
  const limit = Math.min(rawLines.length, MAX_LYRICS_LINES);
  const meta = {};
  let headerOffsetSec = 0;
  const timedEntries = [];
  const plainLines = [];

  for (let i = 0; i < limit; i += 1) {
    const line = rawLines[i].trim();
    if (!line) {
      if (plainLines.length > 0 && plainLines[plainLines.length - 1] !== "") {
        plainLines.push("");
      }
      continue;
    }

    const metaMatch = LRC_META_TAG_RE.exec(line);
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === "offset") {
        const ms = Number.parseFloat(val);
        if (Number.isFinite(ms)) {
          // LRC spec: positive [offset:+500] shifts lyrics earlier or adjusts timestamp;
          // standard players subtract offsetMs from cue timestamp (or add to clock): cueTime - offsetMs/1000
          headerOffsetSec = Math.max(-3600, Math.min(3600, ms / 1000));
        }
      } else if (val) {
        meta[key] = val.slice(0, 200);
      }
      continue;
    }

    LRC_TIME_TAG_RE.lastIndex = 0;
    const timestamps = [];
    let match;
    let lastTagEnd = 0;
    while ((match = LRC_TIME_TAG_RE.exec(line)) !== null) {
      // Only treat leading or contiguous `[mm:ss.xx]` tags as line timestamps
      if (timestamps.length === 0 && match.index > 0) break;
      if (timestamps.length > 0 && line.slice(lastTagEnd, match.index).trim() !== "") break;
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      if (secs >= 60) break;
      const frac = parseLrcFraction(match[3]);
      timestamps.push(mins * 60 + secs + frac);
      lastTagEnd = match.index + match[0].length;
    }

    if (timestamps.length > 0) {
      const lyricBody = line
        .slice(lastTagEnd)
        .replace(LRC_INLINE_WORD_TAG_RE, "")
        .replace(/\s+/g, " ")
        .trim();
      for (const ts of timestamps) {
        timedEntries.push({ time: ts, text: lyricBody, order: timedEntries.length });
      }
    } else {
      const cleanedPlain = line.replace(LRC_INLINE_WORD_TAG_RE, "").trim();
      if (cleanedPlain) plainLines.push(cleanedPlain);
    }
  }

  if (timedEntries.length === 0) {
    while (plainLines.length > 0 && plainLines[plainLines.length - 1] === "") {
      plainLines.pop();
    }
    const cues = plainLines.map((ln) => ({
      time: null,
      endTime: null,
      primary: ln,
      secondary: ""
    }));
    return { synced: false, offsetSec: 0, encoding, meta, cues };
  }

  timedEntries.sort((a, b) => (a.time - b.time) || (a.order - b.order));

  const cues = [];
  for (const item of timedEntries) {
    const adjustedTime = Math.max(0, Math.round((item.time - headerOffsetSec) * 1000) / 1000);
    if (!item.text) {
      // Empty timestamp line (e.g. `[01:20.00]`) marks the end of the previous sung phrase
      const prev = cues[cues.length - 1];
      if (prev && prev.endTime === null && adjustedTime > prev.time + 0.05) {
        prev.endTime = adjustedTime;
      }
      continue;
    }
    // Common placeholder lines emitted by music platforms for instrumental sections
    const prev = cues[cues.length - 1];
    if (prev && Math.abs(adjustedTime - prev.time) <= 0.025) {
      if (item.text !== prev.primary) {
        prev.secondary = prev.secondary
          ? `${prev.secondary}\n${item.text}`
          : item.text;
      }
      continue;
    }
    cues.push({
      time: adjustedTime,
      endTime: null,
      primary: item.text,
      secondary: ""
    });
  }

  if (cues.length === 0) {
    return { synced: false, offsetSec: 0, encoding, meta, cues: [] };
  }
  return {
    synced: true,
    offsetSec: 0,
    encoding,
    meta,
    cues
  };
}

/**
 * O(1) amortized / O(log N) seek lookup for the active lyric cue at `currentTimeSec`.
 * Returns `-1` before the first cue or during an explicit instrumental rest (`endTime`).
 */
export function findActiveLyricIndex(cues, currentTimeSec, lastIndex = -1) {
  if (!Array.isArray(cues) || cues.length === 0 || !Number.isFinite(currentTimeSec)) {
    return -1;
  }
  if (currentTimeSec < cues[0].time) return -1;

  const isHit = (idx) => {
    if (idx < 0 || idx >= cues.length) return false;
    const cur = cues[idx];
    if (currentTimeSec < cur.time) return false;
    if (idx + 1 < cues.length && currentTimeSec >= cues[idx + 1].time) return false;
    return true;
  };

  if (isHit(lastIndex)) {
    const cur = cues[lastIndex];
    return (cur.endTime !== null && currentTimeSec >= cur.endTime) ? -1 : lastIndex;
  }
  if (isHit(lastIndex + 1)) {
    const cur = cues[lastIndex + 1];
    return (cur.endTime !== null && currentTimeSec >= cur.endTime) ? -1 : (lastIndex + 1);
  }

  let lo = 0;
  let hi = cues.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].time <= currentTimeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (ans >= 0 && cues[ans].endTime !== null && currentTimeSec >= cues[ans].endTime) {
    return -1;
  }
  return ans;
}

// ============================================================================
// Embedded Audio Tag Lyrics Extractor (FLAC / Ogg / ID3v2 / WAV / M4A)
// ============================================================================

function decodeSynchsafe32(b0, b1, b2, b3) {
  return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | (b3 & 0x7f);
}

function removeID3Unsync(bytes) {
  const out = new Uint8Array(bytes.length);
  let w = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    out[w] = bytes[i];
    w += 1;
    if (bytes[i] === 0xff && i + 1 < bytes.length && bytes[i + 1] === 0x00) {
      i += 1;
    }
  }
  return out.subarray(0, w);
}

function decodeID3EncodedSlice(enc, bytes) {
  if (!bytes || bytes.length === 0) return "";
  if (enc === 1) {
    // UTF-16 with BOM
    return decodeTrackText(bytes).text.trim();
  }
  if (enc === 2) {
    return new TextDecoder("utf-16be").decode(bytes).replace(/\u0000/g, "").trim();
  }
  if (enc === 3) {
    return new TextDecoder("utf-8").decode(bytes).replace(/\u0000/g, "").trim();
  }
  // enc === 0 (nominal ISO-8859-1, frequently used by legacy Chinese taggers for UTF-8 / GB18030!)
  return decodeTrackText(bytes).text.trim();
}

function skipID3NullTerminated(bytes, start, enc) {
  let pos = start;
  if (enc === 1 || enc === 2) {
    while (pos + 1 < bytes.length) {
      if (bytes[pos] === 0 && bytes[pos + 1] === 0) return pos + 2;
      pos += 2;
    }
    return bytes.length;
  }
  while (pos < bytes.length) {
    if (bytes[pos] === 0) return pos + 1;
    pos += 1;
  }
  return bytes.length;
}

function parseID3USLT(payload) {
  if (!payload || payload.length < 5) return "";
  const enc = payload[0];
  // 3-byte ISO-639-2 language at payload[1..3]
  const bodyStart = skipID3NullTerminated(payload, 4, enc);
  if (bodyStart >= payload.length) return "";
  return decodeID3EncodedSlice(enc, payload.subarray(bodyStart));
}

function formatMsToLrcTag(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const mins = Math.floor(clamped / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;
  return `[${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}]`;
}

function parseID3SYLT(payload) {
  if (!payload || payload.length < 10) return "";
  const enc = payload[0];
  // [1..3] lang, [4] timeStampFormat (1=MPEG frames, 2=milliseconds), [5] contentType
  const tsFormat = payload[4];
  if (tsFormat !== 2) return "";
  let pos = skipID3NullTerminated(payload, 6, enc);
  const lines = [];
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  while (pos < payload.length) {
    const nextNull = skipID3NullTerminated(payload, pos, enc);
    const termLen = (enc === 1 || enc === 2) ? 2 : 1;
    const textSlice = payload.subarray(pos, Math.max(pos, nextNull - termLen));
    pos = nextNull;
    if (pos + 4 > payload.length) break;
    const ms = dv.getUint32(pos, false);
    pos += 4;
    const txt = decodeID3EncodedSlice(enc, textSlice).replace(/\r?\n/g, " ").trim();
    if (txt) {
      lines.push(`${formatMsToLrcTag(ms)}${txt}`);
    }
  }
  return lines.join("\n");
}

function parseID3TXXX(payload) {
  if (!payload || payload.length < 4) return null;
  const enc = payload[0];
  const nextNull = skipID3NullTerminated(payload, 1, enc);
  const termLen = (enc === 1 || enc === 2) ? 2 : 1;
  const desc = decodeID3EncodedSlice(enc, payload.subarray(1, Math.max(1, nextNull - termLen))).toUpperCase();
  if (desc !== "LYRICS" && desc !== "UNSYNCEDLYRICS" && desc !== "LYRIC") return null;
  const val = decodeID3EncodedSlice(enc, payload.subarray(nextNull));
  return val ? { key: desc, value: val } : null;
}

function extractLyricsFromVorbisComments(block) {
  if (!block || block.length < 8) return "";
  const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
  let pos = 0;
  const vendorLen = dv.getUint32(pos, true);
  pos += 4 + vendorLen;
  if (pos + 4 > block.length) return "";
  const count = Math.min(4096, dv.getUint32(pos, true));
  pos += 4;

  let syncedLyrics = "";
  let unsyncedLyrics = "";
  for (let i = 0; i < count && pos + 4 <= block.length; i += 1) {
    const cLen = dv.getUint32(pos, true);
    pos += 4;
    if (cLen <= 0 || pos + cLen > block.length) break;
    const raw = decodeTrackText(block.subarray(pos, pos + cLen)).text;
    pos += cLen;
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    const k = raw.slice(0, eq).trim().toUpperCase();
    const v = raw.slice(eq + 1).trim();
    if (!v) continue;
    if (k === "LYRICS" && !syncedLyrics) syncedLyrics = v;
    else if ((k === "UNSYNCEDLYRICS" || k === "LYRIC") && !unsyncedLyrics) unsyncedLyrics = v;
  }
  return syncedLyrics || unsyncedLyrics;
}

function extractLyricsFromID3v2Buffer(bytes) {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
    return { lyrics: "", neededBytes: 0 };
  }
  const ver = bytes[3];
  const flags = bytes[5];
  const tagSize = decodeSynchsafe32(bytes[6], bytes[7], bytes[8], bytes[9]);
  const totalNeeded = 10 + tagSize;
  if (tagSize <= 0) return { lyrics: "", neededBytes: 0 };

  let tagBody = bytes.subarray(10, Math.min(bytes.length, totalNeeded));
  if ((flags & 0x80) !== 0 && ver <= 3) {
    tagBody = removeID3Unsync(tagBody);
  }

  let pos = 0;
  const view = new DataView(tagBody.buffer, tagBody.byteOffset, tagBody.byteLength);
  if ((flags & 0x40) !== 0 && tagBody.length >= 4) {
    const extSize = ver === 4
      ? decodeSynchsafe32(tagBody[0], tagBody[1], tagBody[2], tagBody[3])
      : view.getUint32(0, false) + 4;
    if (extSize > 0 && extSize < tagBody.length) pos += extSize;
  }

  const hdrLen = ver === 2 ? 6 : 10;
  let sylt = "";
  let uslt = "";
  let txxx = "";

  while (pos + hdrLen <= tagBody.length) {
    if (tagBody[pos] === 0) break;
    let fid = "";
    let fsize = 0;
    let frameFlags = 0;
    if (ver === 2) {
      fid = String.fromCharCode(tagBody[pos], tagBody[pos + 1], tagBody[pos + 2]);
      fsize = (tagBody[pos + 3] << 16) | (tagBody[pos + 4] << 8) | tagBody[pos + 5];
    } else {
      fid = String.fromCharCode(tagBody[pos], tagBody[pos + 1], tagBody[pos + 2], tagBody[pos + 3]);
      fsize = ver === 4
        ? decodeSynchsafe32(tagBody[pos + 4], tagBody[pos + 5], tagBody[pos + 6], tagBody[pos + 7])
        : view.getUint32(pos + 4, false);
      frameFlags = tagBody[pos + 9];
    }
    pos += hdrLen;
    if (fsize <= 0 || pos + fsize > tagBody.length) break;
    let payload = tagBody.subarray(pos, pos + fsize);
    pos += fsize;

    if (ver === 4 && (frameFlags & 0x02) !== 0) payload = removeID3Unsync(payload);
    if (ver === 4 && (frameFlags & 0x01) !== 0 && payload.length >= 4) payload = payload.subarray(4);

    if ((fid === "SYLT" || fid === "SLT") && !sylt) {
      sylt = parseID3SYLT(payload);
    } else if ((fid === "USLT" || fid === "ULT") && !uslt) {
      uslt = parseID3USLT(payload);
    } else if ((fid === "TXXX" || fid === "TXX") && !txxx) {
      const tx = parseID3TXXX(payload);
      if (tx?.value) txxx = tx.value;
    }
  }

  const found = sylt || uslt || txxx;
  if (found) return { lyrics: found, neededBytes: 0 };
  if (bytes.length < totalNeeded && totalNeeded <= MAX_LYRICS_BYTES * 2) {
    return { lyrics: "", neededBytes: totalNeeded };
  }
  return { lyrics: "", neededBytes: 0 };
}

function extractLyricsFromMoovBuffer(moovBytes) {
  let found = "";
  const walk = (buf, fn) => {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let pos = 0;
    while (pos + 8 <= buf.length && !found) {
      let bSize = dv.getUint32(pos, false);
      const bType = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
      let hdr = 8;
      if (bSize === 1) {
        if (pos + 16 > buf.length) break;
        const hi = dv.getUint32(pos + 8, false);
        const lo = dv.getUint32(pos + 12, false);
        bSize = hi * 4294967296 + lo;
        hdr = 16;
      } else if (bSize === 0) {
        bSize = buf.length - pos;
      }
      if (bSize < hdr || pos + bSize > buf.length) break;
      fn(bType, buf.subarray(pos + hdr, pos + bSize));
      pos += bSize;
    }
  };

  const inspectMeta = (meta) => {
    let start = 0;
    if (meta.length >= 12) {
      const maybe = String.fromCharCode(meta[4], meta[5], meta[6], meta[7]);
      if (maybe !== "hdlr" && maybe !== "ilst" && maybe !== "keys") start = 4;
    }
    walk(meta.subarray(start), (bType, payload) => {
      if (bType !== "ilst") return;
      walk(payload, (itemType, itemPayload) => {
        if (itemType === "\xa9lyr") {
          walk(itemPayload, (dType, dPayload) => {
            if (dType === "data" && dPayload.length > 8 && !found) {
              found = decodeTrackText(dPayload.subarray(8)).text.trim();
            }
          });
        }
      });
    });
  };

  walk(moovBytes, (bType, payload) => {
    if (bType === "udta") {
      walk(payload, (uType, uPayload) => {
        if (uType === "meta") inspectMeta(uPayload);
      });
    } else if (bType === "meta") {
      inspectMeta(payload);
    }
  });
  return found;
}

/**
 * Extracts embedded lyrics from an audio file byte buffer (head slice or full buffer).
 * Returns `{ lyrics: string, nextRange: { start: number, end: number } | null }`.
 * If `nextRange` is non-null (e.g. large ID3v2/FLAC block or MP4 `moov` after `mdat`),
 * the caller may optionally fetch that single range and pass it to `extractEmbeddedAudioLyrics`.
 */
export function extractEmbeddedAudioLyrics(inputBuffer, { totalSize = 0, isTailMoovSlice = false } = {}) {
  const bytes = inputBuffer instanceof Uint8Array
    ? inputBuffer
    : (inputBuffer instanceof ArrayBuffer ? new Uint8Array(inputBuffer) : new Uint8Array(0));
  if (bytes.length < 12) return { lyrics: "", nextRange: null };

  if (isTailMoovSlice) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    while (pos + 8 <= bytes.length) {
      let bSize = dv.getUint32(pos, false);
      const bType = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      let hdr = 8;
      if (bSize === 1 && pos + 16 <= bytes.length) {
        bSize = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
        hdr = 16;
      } else if (bSize === 0) {
        bSize = bytes.length - pos;
      }
      if (bSize < hdr || pos + bSize > bytes.length) break;
      if (bType === "moov") {
        return { lyrics: extractLyricsFromMoovBuffer(bytes.subarray(pos + hdr, pos + bSize)), nextRange: null };
      }
      pos += bSize;
    }
    return { lyrics: "", nextRange: null };
  }

  // 1. FLAC ("fLaC")
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    let pos = 4;
    while (pos + 4 <= bytes.length) {
      const isLast = (bytes[pos] & 0x80) !== 0;
      const bType = bytes[pos] & 0x7f;
      const bLen = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      pos += 4;
      if (pos + bLen > bytes.length) {
        if (bType === 4 && pos + bLen <= MAX_LYRICS_BYTES * 2) {
          return { lyrics: "", nextRange: { start: 0, end: pos + bLen - 1 } };
        }
        break;
      }
      if (bType === 4) {
        const lyr = extractLyricsFromVorbisComments(bytes.subarray(pos, pos + bLen));
        return { lyrics: lyr, nextRange: null };
      }
      pos += bLen;
      if (isLast) break;
    }
    return { lyrics: "", nextRange: null };
  }

  // 2. Ogg Opus / Ogg Vorbis ("OggS")
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    const chunks = [];
    let totalChunkLen = 0;
    let pos = 0;
    let packets = 0;
    while (pos + 27 <= bytes.length && packets < 4) {
      if (bytes[pos] !== 0x4f || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) break;
      const segCount = bytes[pos + 26];
      if (pos + 27 + segCount > bytes.length) break;
      let dataPos = pos + 27 + segCount;
      for (let s = 0; s < segCount; s += 1) {
        const segLen = bytes[pos + 27 + s];
        if (dataPos + segLen > bytes.length) return { lyrics: "", nextRange: null };
        chunks.push(bytes.subarray(dataPos, dataPos + segLen));
        totalChunkLen += segLen;
        dataPos += segLen;
        if (segLen < 255) {
          const pkt = new Uint8Array(totalChunkLen);
          let w = 0;
          for (const c of chunks) {
            pkt.set(c, w);
            w += c.length;
          }
          chunks.length = 0;
          totalChunkLen = 0;
          packets += 1;
          if (pkt.length >= 8 && String.fromCharCode(...pkt.subarray(0, 8)) === "OpusTags") {
            return { lyrics: extractLyricsFromVorbisComments(pkt.subarray(8)), nextRange: null };
          }
          if (pkt.length >= 7 && pkt[0] === 0x03 && String.fromCharCode(...pkt.subarray(1, 7)) === "vorbis") {
            return { lyrics: extractLyricsFromVorbisComments(pkt.subarray(7)), nextRange: null };
          }
        }
      }
      pos = dataPos;
    }
    return { lyrics: "", nextRange: null };
  }

  // 3. ID3v2 ("ID3")
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const res = extractLyricsFromID3v2Buffer(bytes);
    return {
      lyrics: res.lyrics,
      nextRange: res.neededBytes > bytes.length ? { start: 0, end: res.neededBytes - 1 } : null
    };
  }

  // 4. RIFF WAVE ("RIFF....WAVE") with trailing/embedded "id3 " chunk
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const cid = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]).toLowerCase();
      const cSize = dv.getUint32(pos + 4, true);
      pos += 8;
      if (cid === "id3 " && pos + cSize <= bytes.length) {
        const res = extractLyricsFromID3v2Buffer(bytes.subarray(pos, pos + cSize));
        return { lyrics: res.lyrics, nextRange: null };
      }
      pos += cSize + (cSize % 2);
    }
    return { lyrics: "", nextRange: null };
  }

  // 5. ISO-BMFF M4A / MP4 ("ftyp" / "moov" / "mdat")
  const box4 = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  if (box4 === "ftyp" || box4 === "moov" || box4 === "mdat" || box4 === "free") {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    while (pos + 8 <= bytes.length) {
      let bSize = dv.getUint32(pos, false);
      const bType = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      let hdr = 8;
      if (bSize === 1) {
        if (pos + 16 > bytes.length) break;
        bSize = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
        hdr = 16;
      } else if (bSize === 0) {
        bSize = (totalSize || bytes.length) - pos;
      }
      if (bSize < hdr) break;
      if (bType === "moov") {
        if (pos + bSize <= bytes.length) {
          return { lyrics: extractLyricsFromMoovBuffer(bytes.subarray(pos + hdr, pos + bSize)), nextRange: null };
        }
        if (bSize <= 4 * 1024 * 1024) {
          return { lyrics: "", nextRange: { start: pos, end: pos + bSize - 1, tailMoov: true } };
        }
        return { lyrics: "", nextRange: null };
      }
      if (pos + bSize > bytes.length) {
        if (totalSize > pos + bSize && totalSize - (pos + bSize) <= 4 * 1024 * 1024) {
          return { lyrics: "", nextRange: { start: pos + bSize, end: totalSize - 1, tailMoov: true } };
        }
        break;
      }
      pos += bSize;
    }
  }

  return { lyrics: "", nextRange: null };
}

// ============================================================================
// Subtitle Parsers (SRT, WebVTT, Lightweight Dialogue ASS/SSA)
// ============================================================================

const HTML_ENTITY_MAP = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00A0"],
  ["lrm", ""],
  ["rlm", ""]
]);

function decodeSafeEntities(str) {
  if (!str || !str.includes("&")) return str;
  return str.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, ent) => {
    if (ent[0] === "#") {
      const code = ent[1].toLowerCase() === "x"
        ? Number.parseInt(ent.slice(2), 16)
        : Number.parseInt(ent.slice(1), 10);
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    const mapped = HTML_ENTITY_MAP.get(ent.toLowerCase());
    return mapped !== undefined ? mapped : full;
  });
}

const KNOWN_SUB_HTML_TAG_RE = /<(\/?)(b|i|u|s|font|c|v|lang|ruby|rt|span|div|p|br|script|style|img|svg|iframe|object|embed|link|meta)(?:\.[^>\s]*)?(?:\s[^>]*)?>|<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{2,3}>/gi;

/**
 * Tokenizes an SRT/VTT line into XSS-safe `{ text, bold, italic, underline }` segments.
 */
function tokenizeSrtVttMarkupLines(rawBlock) {
  // Strip any embedded <script>...</script> or <style>...</style> blocks completely first
  const cleaned = rawBlock
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/\{\\an([1-9])\}/gi, "");

  const linesOut = [];
  let curLine = [];
  let bold = 0;
  let italic = 0;
  let underline = 0;

  const pushText = (chunk) => {
    if (!chunk) return;
    const decoded = decodeSafeEntities(chunk);
    if (!decoded) return;
    const parts = decoded.split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        linesOut.push(curLine);
        curLine = [];
      }
      const seg = parts[i];
      if (seg) {
        curLine.push({
          text: seg,
          ...(bold > 0 ? { bold: true } : {}),
          ...(italic > 0 ? { italic: true } : {}),
          ...(underline > 0 ? { underline: true } : {})
        });
      }
    }
  };

  let lastIdx = 0;
  KNOWN_SUB_HTML_TAG_RE.lastIndex = 0;
  let m;
  while ((m = KNOWN_SUB_HTML_TAG_RE.exec(cleaned)) !== null) {
    if (m.index > lastIdx) {
      pushText(cleaned.slice(lastIdx, m.index));
    }
    const closing = m[1] === "/";
    const tag = (m[2] || "").toLowerCase();
    if (tag === "b") bold = closing ? Math.max(0, bold - 1) : bold + 1;
    else if (tag === "i") italic = closing ? Math.max(0, italic - 1) : italic + 1;
    else if (tag === "u") underline = closing ? Math.max(0, underline - 1) : underline + 1;
    else if (tag === "br" && !closing) {
      linesOut.push(curLine);
      curLine = [];
    }
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < cleaned.length) {
    pushText(cleaned.slice(lastIdx));
  }
  linesOut.push(curLine);

  return linesOut
    .map((segs) => trimTokenLine(segs))
    .filter((segs) => segs.length > 0);
}

function trimTokenLine(segments) {
  if (!segments.length) return [];
  const copy = segments.map((s) => ({ ...s }));
  copy[0].text = copy[0].text.replace(/^[ \t]+/, "");
  copy[copy.length - 1].text = copy[copy.length - 1].text.replace(/[ \t]+$/, "");
  return copy.filter((s) => s.text.length > 0);
}

function joinCuePlainText(lines) {
  return lines
    .map((segs) => segs.map((s) => s.text).join(""))
    .filter(Boolean)
    .join("\n");
}

function parseSrtVttTimestamp(raw) {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})$/.exec(raw.trim());
  if (!m) return NaN;
  const hrs = m[1] ? Number(m[1]) : 0;
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  if (mins >= 60 || secs >= 60) return NaN;
  const msStr = m[4].padEnd(3, "0").slice(0, 3);
  return hrs * 3600 + mins * 60 + secs + Number(msStr) / 1000;
}

function detectSrtVttAlign(rawText, cueSettings = "") {
  const anMatch = /\{\\an([1-9])\}/i.exec(rawText);
  if (anMatch) return Number(anMatch[1]);

  let horizontal = 2; // 1=left, 2=center, 3=right
  let vertical = 0;   // 0=bottom, 1=middle, 2=top
  if (cueSettings) {
    const alignM = /\balign:(start|left|center|middle|end|right)\b/i.exec(cueSettings);
    if (alignM) {
      const a = alignM[1].toLowerCase();
      if (a === "start" || a === "left") horizontal = 1;
      else if (a === "end" || a === "right") horizontal = 3;
    }
    const lineM = /\bline:(-?\d+(?:\.\d+)?)(%)?/i.exec(cueSettings);
    if (lineM) {
      const val = Number(lineM[1]);
      const isPct = lineM[2] === "%";
      if ((isPct && val >= 0 && val <= 25) || (!isPct && val >= 0 && val <= 2)) {
        vertical = 2;
      } else if (isPct && val > 25 && val < 65) {
        vertical = 1;
      }
    }
  }
  return vertical * 3 + horizontal;
}

function finalizeSubtitleTimeline(cues, format, encoding) {
  cues.sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const maxEnds = new Float64Array(cues.length);
  let runningMax = 0;
  for (let i = 0; i < cues.length; i += 1) {
    if (cues[i].end > runningMax) runningMax = cues[i].end;
    maxEnds[i] = runningMax;
  }
  return { format, encoding, cues, maxEnds };
}

export function parseSrtOrVtt(text, format = "srt", encoding = "utf-8") {
  const blocks = text.split(/\n{2,}/);
  const cues = [];

  for (let b = 0; b < blocks.length && cues.length < MAX_SUBTITLE_CUES; b += 1) {
    const rawBlock = blocks[b].trim();
    if (!rawBlock) continue;
    if (b === 0 && /^WEBVTT\b/i.test(rawBlock)) {
      const arrowInHeader = rawBlock.indexOf("-->");
      if (arrowInHeader < 0) continue;
    }
    if (/^(?:NOTE|STYLE|REGION)\b/i.test(rawBlock) && !rawBlock.includes("-->")) {
      continue;
    }

    const lines = rawBlock.split("\n");
    let arrowLineIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 4); i += 1) {
      if (lines[i].includes("-->")) {
        arrowLineIdx = i;
        break;
      }
    }
    if (arrowLineIdx < 0) continue;

    const timingLine = lines[arrowLineIdx];
    const arrowPos = timingLine.indexOf("-->");
    const leftStr = timingLine.slice(0, arrowPos).trim();
    const rightParts = timingLine.slice(arrowPos + 3).trim().split(/\s+/);
    const rightStr = rightParts[0] || "";
    const settingsStr = rightParts.slice(1).join(" ");

    const start = parseSrtVttTimestamp(leftStr);
    const end = parseSrtVttTimestamp(rightStr);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const payloadRaw = lines.slice(arrowLineIdx + 1).join("\n").trim();
    if (!payloadRaw) continue;

    const align = detectSrtVttAlign(payloadRaw, settingsStr);
    const tokenLines = tokenizeSrtVttMarkupLines(payloadRaw);
    if (!tokenLines.length) continue;

    cues.push({
      start,
      end,
      align,
      color: "",
      lines: tokenLines,
      plainText: joinCuePlainText(tokenLines)
    });
  }

  return finalizeSubtitleTimeline(cues, format, encoding);
}

// Legacy SSA alignment (1..3 bottom, 5..7 top, 9..11 middle) -> ASS Numpad (1..9)
function normalizeAssAlignment(val, isLegacySsa = false) {
  const n = Number.parseInt(val, 10);
  if (!Number.isInteger(n)) return 2;
  if (!isLegacySsa) {
    return (n >= 1 && n <= 9) ? n : 2;
  }
  if (n >= 1 && n <= 3) return n;
  if (n >= 5 && n <= 7) return n + 2;  // 5->7, 6->8, 7->9 (top)
  if (n >= 9 && n <= 11) return n - 5; // 9->4, 10->5, 11->6 (middle)
  return 2;
}

function parseAssColor(rawHexBgr) {
  // ASS color format: &HAABBGGRR& or &HBBGGRR&
  const m = /&H([0-9a-fA-F]{6,8})&?/.exec(rawHexBgr);
  if (!m) return "";
  const hex = m[1].length === 8 ? m[1].slice(2) : m[1].padStart(6, "0");
  const bb = Number.parseInt(hex.slice(0, 2), 16);
  const gg = Number.parseInt(hex.slice(2, 4), 16);
  const rr = Number.parseInt(hex.slice(4, 6), 16);
  // Reject very dark colors (< 28% perceived luminance) that become unreadable over dark video frames
  const lum = 0.299 * rr + 0.587 * gg + 0.114 * bb;
  if (lum < 72) return "";
  const toHex = (v) => v.toString(16).padStart(2, "0");
  const css = `#${toHex(rr)}${toHex(gg)}${toHex(bb)}`;
  return css === "#ffffff" ? "" : css;
}

function parseAssTimestamp(raw) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})[.:](\d{1,3})$/.exec(raw.trim());
  if (!m) return NaN;
  const hrs = Number(m[1]);
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  if (mins >= 60 || secs >= 60) return NaN;
  const fracStr = m[4];
  const frac = fracStr.length <= 2 ? Number(fracStr.padEnd(2, "0")) / 100 : Number(fracStr) / 1000;
  return hrs * 3600 + mins * 60 + secs + frac;
}

function splitAssFields(rawAfterColon, columnCount) {
  const out = [];
  let start = 0;
  for (let col = 0; col < columnCount - 1; col += 1) {
    const comma = rawAfterColon.indexOf(",", start);
    if (comma < 0) {
      out.push(rawAfterColon.slice(start).trim());
      return out;
    }
    out.push(rawAfterColon.slice(start, comma).trim());
    start = comma + 1;
  }
  // Last column (Text) preserves all remaining commas intact
  out.push(rawAfterColon.slice(start));
  return out;
}

function parseAssDialoguePayload(rawText, defaultStyle) {
  let align = defaultStyle?.align || 2;
  let alignLocked = false;
  let color = defaultStyle?.color || "";
  let bold = Boolean(defaultStyle?.bold);
  let italic = Boolean(defaultStyle?.italic);
  let underline = Boolean(defaultStyle?.underline);
  let drawingLevel = 0;

  const linesOut = [];
  let curLine = [];

  const emitChunk = (chunk) => {
    if (!chunk || drawingLevel > 0) return;
    // Handle ASS line breaks \N, \n, and hard space \h
    const replaced = chunk
      .replace(/\\h/g, "\u00A0")
      .replace(/\\[Nn]/g, "\n");
    const parts = replaced.split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        linesOut.push(curLine);
        curLine = [];
      }
      if (parts[i]) {
        curLine.push({
          text: parts[i],
          ...(bold ? { bold: true } : {}),
          ...(italic ? { italic: true } : {}),
          ...(underline ? { underline: true } : {})
        });
      }
    }
  };

  let pos = 0;
  while (pos < rawText.length) {
    const open = rawText.indexOf("{", pos);
    if (open < 0) {
      emitChunk(rawText.slice(pos));
      break;
    }
    if (open > pos) {
      emitChunk(rawText.slice(pos, open));
    }
    const close = rawText.indexOf("}", open + 1);
    if (close < 0) {
      break;
    }
    const tagBlock = rawText.slice(open + 1, close);
    // Strip nested animation blocks \t(...) before scanning tags so inner tags don't corrupt base state
    const staticTags = tagBlock.replace(/\\t\([^)]*\)/gi, "");

    for (const part of staticTags.split("\\")) {
      const cmd = part.trim();
      if (!cmd) continue;
      let m;
      if ((m = /^an([1-9])\b/i.exec(cmd))) {
        if (!alignLocked) {
          align = Number(m[1]);
          alignLocked = true;
        }
      } else if ((m = /^a(10|11|[1-9])\b/i.exec(cmd))) {
        if (!alignLocked) {
          align = normalizeAssAlignment(m[1], true);
          alignLocked = true;
        }
      } else if ((m = /^p([0-9]+)\b/i.exec(cmd))) {
        drawingLevel = Number(m[1]);
      } else if ((m = /^b([01]|[1-9]00)\b/i.exec(cmd))) {
        const bv = Number(m[1]);
        bold = bv === 1 || bv >= 600;
      } else if ((m = /^i([01])\b/i.exec(cmd))) {
        italic = m[1] === "1";
      } else if ((m = /^u([01])\b/i.exec(cmd))) {
        underline = m[1] === "1";
      } else if ((m = /^(?:1?c)(&H[0-9a-fA-F]{6,8}&?)/i.exec(cmd))) {
        const parsedC = parseAssColor(m[1]);
        if (parsedC) color = parsedC;
      } else if (/^r\b/i.test(cmd)) {
        bold = Boolean(defaultStyle?.bold);
        italic = Boolean(defaultStyle?.italic);
        underline = Boolean(defaultStyle?.underline);
        color = defaultStyle?.color || "";
      }
    }
    pos = close + 1;
  }
  linesOut.push(curLine);

  const finalLines = linesOut
    .map((segs) => trimTokenLine(segs))
    .filter((segs) => segs.length > 0);
  return { align, color, lines: finalLines };
}

export function parseLightweightASS(text, encoding = "utf-8") {
  const rawLines = text.split("\n");
  let section = "";
  let isLegacySsaStyles = false;
  let styleCols = null;
  let eventCols = null;
  const styles = new Map();
  const rawCues = [];

  for (let i = 0; i < rawLines.length && rawCues.length < MAX_SUBTITLE_CUES; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith(";")) continue;

    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      section = trimmed.slice(1, -1).trim().toLowerCase();
      if (section === "v4 styles") isLegacySsaStyles = true;
      else if (section === "v4+ styles") isLegacySsaStyles = false;
      continue;
    }

    if (section === "v4+ styles" || section === "v4 styles") {
      if (/^format\s*:/i.test(trimmed)) {
        const after = trimmed.slice(trimmed.indexOf(":") + 1);
        styleCols = after.split(",").map((c) => c.trim().toLowerCase());
      } else if (/^style\s*:/i.test(trimmed) && styleCols) {
        const after = trimmed.slice(trimmed.indexOf(":") + 1);
        const vals = splitAssFields(after, styleCols.length);
        const nameIdx = styleCols.indexOf("name");
        if (nameIdx < 0 || !vals[nameIdx]) continue;
        const alignIdx = styleCols.indexOf("alignment");
        const boldIdx = styleCols.indexOf("bold");
        const italicIdx = styleCols.indexOf("italic");
        const colorIdx = styleCols.indexOf("primarycolour");
        styles.set(vals[nameIdx].trim().toLowerCase(), {
          align: alignIdx >= 0 ? normalizeAssAlignment(vals[alignIdx], isLegacySsaStyles) : 2,
          bold: boldIdx >= 0 && (vals[boldIdx] === "-1" || vals[boldIdx] === "1" || Number(vals[boldIdx]) >= 600),
          italic: italicIdx >= 0 && (vals[italicIdx] === "-1" || vals[italicIdx] === "1"),
          color: colorIdx >= 0 ? parseAssColor(vals[colorIdx]) : ""
        });
      }
    } else if (section === "events") {
      if (/^format\s*:/i.test(trimmed)) {
        const after = trimmed.slice(trimmed.indexOf(":") + 1);
        eventCols = after.split(",").map((c) => c.trim().toLowerCase());
      } else if (/^dialogue\s*:/i.test(trimmed)) {
        const cols = eventCols || ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
        const after = trimmed.slice(trimmed.indexOf(":") + 1);
        const vals = splitAssFields(after, cols.length);
        const startIdx = cols.indexOf("start");
        const endIdx = cols.indexOf("end");
        const styleIdx = cols.indexOf("style");
        const textIdx = cols.indexOf("text");
        if (startIdx < 0 || endIdx < 0 || textIdx < 0 || vals.length <= textIdx) continue;

        const start = parseAssTimestamp(vals[startIdx]);
        const end = parseAssTimestamp(vals[endIdx]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

        const styleKey = (styleIdx >= 0 ? vals[styleIdx] : "default").trim().replace(/^\*/, "").toLowerCase();
        const defStyle = styles.get(styleKey) || styles.get("default") || null;
        const parsed = parseAssDialoguePayload(vals[textIdx], defStyle);
        if (!parsed.lines.length) continue;

        rawCues.push({
          start,
          end,
          align: parsed.align,
          color: parsed.color,
          lines: parsed.lines,
          plainText: joinCuePlainText(parsed.lines)
        });
      }
    }
  }

  // Deduplicate identical simultaneous ASS cues (e.g. multi-layer drop-shadow duplicates common in fansubs!)
  rawCues.sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const deduped = [];
  for (const cue of rawCues) {
    const prev = deduped[deduped.length - 1];
    if (prev &&
        Math.abs(prev.start - cue.start) < 0.02 &&
        Math.abs(prev.end - cue.end) < 0.02 &&
        prev.align === cue.align &&
        prev.plainText === cue.plainText) {
      continue;
    }
    deduped.push(cue);
  }

  return finalizeSubtitleTimeline(deduped, "ass", encoding);
}

/**
 * Auto-detects subtitle format (ASS/SSA vs WebVTT vs SRT) and parses into a normalized timeline.
 */
export function parseSubtitles(rawInput, fileName = "") {
  const { text, encoding } = decodeTrackText(rawInput);
  const trimmed = text.trim();
  if (!trimmed) {
    return { format: "srt", encoding, cues: [], maxEnds: new Float64Array(0) };
  }
  const { ext } = splitFileStem(fileName);
  if (ext === "ass" || ext === "ssa" || /^\[Script Info\]/im.test(trimmed) || /^\[Events\]/im.test(trimmed)) {
    return parseLightweightASS(trimmed, encoding);
  }
  if (ext === "vtt" || /^WEBVTT\b/i.test(trimmed)) {
    return parseSrtOrVtt(trimmed, "vtt", encoding);
  }
  return parseSrtOrVtt(trimmed, "srt", encoding);
}

/**
 * Finds all simultaneously active subtitle cues at `currentTimeSec` in O(log N + K) time
 * using binary search + prefix-maximum early termination (`maxEnds`).
 */
export function findActiveSubtitleCues(timeline, currentTimeSec) {
  if (!timeline || !Array.isArray(timeline.cues) || timeline.cues.length === 0 || !Number.isFinite(currentTimeSec)) {
    return [];
  }
  const { cues, maxEnds } = timeline;
  if (currentTimeSec < cues[0].start) return [];

  // Find rightmost index where cues[idx].start <= currentTimeSec
  let lo = 0;
  let hi = cues.length - 1;
  let upper = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= currentTimeSec) {
      upper = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (upper < 0) return [];

  const active = [];
  for (let i = upper; i >= 0; i -= 1) {
    if (maxEnds && maxEnds[i] <= currentTimeSec) {
      break;
    }
    if (cues[i].end > currentTimeSec) {
      active.push(cues[i]);
    }
  }
  active.reverse();
  return active;
}
