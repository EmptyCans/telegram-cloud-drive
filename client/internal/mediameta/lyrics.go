package mediameta

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"path/filepath"
	"strings"
)

const MaxEmbeddedLyricsBytes = 1024 * 1024 // 1 MiB hard cap

// IsLyricsCandidateFileName reports whether fileName is an audio/media container
// that can carry embedded lyrics metadata tags.
func IsLyricsCandidateFileName(fileName, mimeType string) bool {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(mimeType)), "audio/") {
		return true
	}
	switch strings.ToLower(filepath.Ext(fileName)) {
	case ".mp3", ".flac", ".m4a", ".mp4", ".mov", ".ogg", ".oga", ".opus", ".wav", ".mka", ".webm", ".aac":
		return true
	}
	return false
}

// ExtractLyrics extracts embedded synced or unsynced lyrics from a seekable audio stream
// (FLAC/Ogg/Opus VORBIS_COMMENT, MP3/WAV ID3v2 SYLT/USLT/TXXX:LYRICS, MP4/M4A ©lyr, MKA/WebM Tags).
// Returns raw bytes (either UTF-8 or legacy 8-bit encoding such as GB18030 from ID3v2 enc=0)
// so callers can pass non-UTF-8 bytes losslessly to WHATWG TextDecoder on the frontend.
func ExtractLyrics(rs io.ReadSeeker, size int64, fileName string) ([]byte, bool) {
	if rs == nil || size <= 12 {
		return nil, false
	}
	defer func() {
		_, _ = rs.Seek(0, io.SeekStart)
	}()
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return nil, false
	}

	var magic [16]byte
	n, _ := io.ReadFull(rs, magic[:])
	if n < 12 {
		return nil, false
	}
	_, _ = rs.Seek(0, io.SeekStart)

	ext := strings.ToLower(filepath.Ext(fileName))
	var raw []byte

	switch {
	case bytes.Equal(magic[:4], []byte("fLaC")):
		raw = extractFLACLyrics(rs, size)
	case bytes.Equal(magic[:4], []byte("OggS")):
		raw = extractOggLyrics(rs, size)
	case bytes.Equal(magic[:4], []byte("RIFF")) && bytes.Equal(magic[8:12], []byte("WAVE")):
		raw = extractWAVLyrics(rs, size)
	case bytes.Equal(magic[:4], []byte{0x1A, 0x45, 0xDF, 0xA3}):
		raw = extractEBMLLyrics(rs, size)
	case isISOBMFFMagic(magic[:12]) || ext == ".m4a" || ext == ".mp4" || ext == ".mov":
		raw = extractMP4Lyrics(rs, size)
	case bytes.Equal(magic[:3], []byte("ID3")) || ext == ".mp3":
		raw = extractID3v2LyricsAt(rs, 0)
	}

	raw = bytes.TrimSpace(bytes.TrimRight(raw, "\x00"))
	if len(raw) == 0 {
		return nil, false
	}
	if len(raw) > MaxEmbeddedLyricsBytes {
		raw = raw[:MaxEmbeddedLyricsBytes]
	}
	return raw, true
}

func extractFLACLyrics(rs io.ReadSeeker, size int64) []byte {
	var sig [4]byte
	if _, err := io.ReadFull(rs, sig[:]); err != nil || string(sig[:]) != "fLaC" {
		return nil
	}
	for blockCount := 0; blockCount < 64; blockCount++ {
		var hdr [4]byte
		if _, err := io.ReadFull(rs, hdr[:]); err != nil {
			break
		}
		isLast := (hdr[0] & 0x80) != 0
		blockType := hdr[0] & 0x7F
		blockLen := int64(hdr[1])<<16 | int64(hdr[2])<<8 | int64(hdr[3])
		if blockLen < 0 || blockLen > size {
			break
		}
		nextPos, err := rs.Seek(0, io.SeekCurrent)
		if err != nil {
			break
		}
		nextPos += blockLen

		if blockType == 4 && blockLen > 8 && blockLen <= MaxEmbeddedLyricsBytes*2 {
			buf := make([]byte, blockLen)
			if _, err := io.ReadFull(rs, buf); err == nil {
				if lyr := extractVorbisCommentLyrics(buf); len(lyr) > 0 {
					return lyr
				}
			}
			return nil
		}
		if isLast {
			break
		}
		if _, err := rs.Seek(nextPos, io.SeekStart); err != nil {
			break
		}
	}
	return nil
}

func extractVorbisCommentLyrics(buf []byte) []byte {
	if len(buf) < 8 {
		return nil
	}
	pos := 0
	vendorLen := int(binary.LittleEndian.Uint32(buf[pos : pos+4]))
	pos += 4
	if vendorLen < 0 || pos+vendorLen+4 > len(buf) {
		return nil
	}
	pos += vendorLen
	count := int(binary.LittleEndian.Uint32(buf[pos : pos+4]))
	pos += 4
	if count < 0 || count > 4096 {
		count = min(count, 4096)
	}

	var synced, unsynced []byte
	for i := 0; i < count && pos+4 <= len(buf); i++ {
		cLen := int(binary.LittleEndian.Uint32(buf[pos : pos+4]))
		pos += 4
		if cLen <= 0 || pos+cLen > len(buf) {
			break
		}
		entry := buf[pos : pos+cLen]
		pos += cLen
		eq := bytes.IndexByte(entry, '=')
		if eq <= 0 {
			continue
		}
		key := strings.ToUpper(strings.TrimSpace(string(entry[:eq])))
		val := bytes.TrimSpace(entry[eq+1:])
		if len(val) == 0 {
			continue
		}
		switch key {
		case "LYRICS":
			if len(synced) == 0 {
				synced = append([]byte(nil), val...)
			}
		case "UNSYNCEDLYRICS", "LYRIC":
			if len(unsynced) == 0 {
				unsynced = append([]byte(nil), val...)
			}
		}
	}
	if len(synced) > 0 {
		return synced
	}
	return unsynced
}

func extractOggLyrics(rs io.ReadSeeker, size int64) []byte {
	headLen := min(size, int64(512*1024))
	head := make([]byte, headLen)
	n, _ := io.ReadFull(rs, head)
	head = head[:n]
	if len(head) < 28 || string(head[:4]) != "OggS" {
		return nil
	}

	var packet bytes.Buffer
	pos := 0
	packetsParsed := 0
	for pos+27 <= len(head) && packetsParsed < 4 {
		if string(head[pos:pos+4]) != "OggS" {
			break
		}
		segCount := int(head[pos+26])
		if pos+27+segCount > len(head) {
			break
		}
		lacing := head[pos+27 : pos+27+segCount]
		dataPos := pos + 27 + segCount
		for _, segLen := range lacing {
			if dataPos+int(segLen) > len(head) {
				return nil
			}
			packet.Write(head[dataPos : dataPos+int(segLen)])
			dataPos += int(segLen)
			if segLen < 255 {
				pkt := packet.Bytes()
				packetsParsed++
				if bytes.HasPrefix(pkt, []byte("OpusTags")) {
					return extractVorbisCommentLyrics(pkt[8:])
				}
				if len(pkt) >= 7 && pkt[0] == 0x03 && string(pkt[1:7]) == "vorbis" {
					return extractVorbisCommentLyrics(pkt[7:])
				}
				packet.Reset()
			}
		}
		pos = dataPos
	}
	return nil
}

func extractWAVLyrics(rs io.ReadSeeker, size int64) []byte {
	var hdr [12]byte
	if _, err := io.ReadFull(rs, hdr[:]); err != nil {
		return nil
	}
	if string(hdr[:4]) != "RIFF" || string(hdr[8:12]) != "WAVE" {
		return nil
	}
	for chunks := 0; chunks < 64; chunks++ {
		var ch [8]byte
		if _, err := io.ReadFull(rs, ch[:]); err != nil {
			break
		}
		id := strings.ToLower(string(ch[:4]))
		cSize := binary.LittleEndian.Uint32(ch[4:8])
		curPos, err := rs.Seek(0, io.SeekCurrent)
		if err != nil {
			break
		}
		if id == "id3 " && cSize > 10 && int64(cSize) <= maxEmbeddedArtBytes+MaxEmbeddedLyricsBytes && curPos+int64(cSize) <= size {
			return extractID3v2LyricsAt(rs, curPos)
		}
		next := curPos + int64(cSize)
		if cSize%2 == 1 {
			next++
		}
		if next >= size {
			break
		}
		if _, err := rs.Seek(next, io.SeekStart); err != nil {
			break
		}
	}
	return nil
}

func extractID3v2LyricsAt(rs io.ReadSeeker, startOffset int64) []byte {
	if _, err := rs.Seek(startOffset, io.SeekStart); err != nil {
		return nil
	}
	var hdr [10]byte
	if _, err := io.ReadFull(rs, hdr[:]); err != nil || string(hdr[:3]) != "ID3" {
		return nil
	}
	ver := hdr[3]
	flags := hdr[5]
	tagSize := decodeSynchsafe32(hdr[6:10])
	if tagSize <= 0 {
		return nil
	}
	readLimit := min(int64(tagSize), int64(maxEmbeddedArtBytes+MaxEmbeddedLyricsBytes))
	tagBuf := make([]byte, readLimit)
	n, _ := io.ReadFull(rs, tagBuf)
	tagBuf = tagBuf[:n]

	if (flags&0x80) != 0 && ver <= 3 {
		tagBuf = removeUnsync(tagBuf)
	}

	pos := 0
	if (flags & 0x40) != 0 && len(tagBuf) >= 4 {
		var extSize int
		if ver == 4 {
			extSize = int(decodeSynchsafe32(tagBuf[:4]))
		} else {
			extSize = int(binary.BigEndian.Uint32(tagBuf[:4])) + 4
		}
		if extSize > 0 && extSize < len(tagBuf) {
			pos += extSize
		}
	}

	var sylt, uslt, txxx []byte

	for pos < len(tagBuf) {
		var frameID string
		var frameSize int
		var frameFlags byte
		if ver == 2 {
			if pos+6 > len(tagBuf) || tagBuf[pos] == 0 {
				break
			}
			frameID = string(tagBuf[pos : pos+3])
			frameSize = int(tagBuf[pos+3])<<16 | int(tagBuf[pos+4])<<8 | int(tagBuf[pos+5])
			pos += 6
		} else {
			if pos+10 > len(tagBuf) || tagBuf[pos] == 0 {
				break
			}
			frameID = string(tagBuf[pos : pos+4])
			if ver == 4 {
				frameSize = int(decodeSynchsafe32(tagBuf[pos+4 : pos+8]))
			} else {
				frameSize = int(binary.BigEndian.Uint32(tagBuf[pos+4 : pos+8]))
			}
			frameFlags = tagBuf[pos+9]
			pos += 10
		}
		if frameSize <= 0 || pos+frameSize > len(tagBuf) {
			break
		}
		payload := tagBuf[pos : pos+frameSize]
		pos += frameSize

		if ver == 4 && (frameFlags&0x02) != 0 {
			payload = removeUnsync(payload)
		}
		if ver == 4 && (frameFlags&0x01) != 0 && len(payload) >= 4 {
			payload = payload[4:]
		}

		switch frameID {
		case "SYLT", "SLT":
			if len(sylt) == 0 {
				sylt = decodeID3SYLT(payload)
			}
		case "USLT", "ULT":
			if len(uslt) == 0 {
				uslt = decodeID3USLT(payload)
			}
		case "TXXX", "TXX":
			if len(txxx) == 0 {
				txxx = decodeID3LyricsTXXX(payload)
			}
		}
	}

	if len(sylt) > 0 {
		return sylt
	}
	if len(uslt) > 0 {
		return uslt
	}
	return txxx
}

func skipID3NullTerm(b []byte, start int, enc byte) int {
	pos := start
	if enc == 1 || enc == 2 {
		for pos+1 < len(b) {
			if b[pos] == 0 && b[pos+1] == 0 {
				return pos + 2
			}
			pos += 2
		}
		return len(b)
	}
	if idx := bytes.IndexByte(b[pos:], 0); idx >= 0 {
		return pos + idx + 1
	}
	return len(b)
}

// decodeID3RawOrUTF8 decodes UTF-16/UTF-8 into UTF-8 bytes, while preserving raw 8-bit bytes
// when enc==0 contains legacy non-UTF-8 CJK bytes (e.g. GB18030/GBK) so the browser's
// TextDecoder("gb18030") can decode it losslessly without mojibake.
func decodeID3RawOrUTF8(enc byte, body []byte) []byte {
	switch enc {
	case 1:
		return []byte(strings.TrimSpace(decodeUTF16Bytes(body, true)))
	case 2:
		return []byte(strings.TrimSpace(decodeUTF16Bytes(body, false)))
	case 3:
		trimmed := bytes.TrimRight(body, "\x00")
		if idx := bytes.IndexByte(trimmed, 0); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		return bytes.TrimSpace(trimmed)
	default: // enc == 0
		trimmed := bytes.TrimRight(body, "\x00")
		if idx := bytes.IndexByte(trimmed, 0); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		return bytes.TrimSpace(append([]byte(nil), trimmed...))
	}
}

func decodeID3USLT(payload []byte) []byte {
	if len(payload) < 5 {
		return nil
	}
	enc := payload[0]
	bodyStart := skipID3NullTerm(payload, 4, enc)
	if bodyStart >= len(payload) {
		return nil
	}
	return decodeID3RawOrUTF8(enc, payload[bodyStart:])
}

func decodeID3SYLT(payload []byte) []byte {
	if len(payload) < 10 {
		return nil
	}
	enc := payload[0]
	if payload[4] != 2 { // 2 = milliseconds timestamp format
		return nil
	}
	pos := skipID3NullTerm(payload, 6, enc)
	termLen := 1
	if enc == 1 || enc == 2 {
		termLen = 2
	}
	var lines []string
	for pos < len(payload) {
		nextNull := skipID3NullTerm(payload, pos, enc)
		endText := max(pos, nextNull-termLen)
		textSlice := payload[pos:endText]
		pos = nextNull
		if pos+4 > len(payload) {
			break
		}
		ms := binary.BigEndian.Uint32(payload[pos : pos+4])
		pos += 4
		txt := strings.TrimSpace(strings.ReplaceAll(decodeID3StringByEnc(enc, textSlice), "\n", " "))
		if txt != "" {
			mins := ms / 60000
			secs := (ms % 60000) / 1000
			millis := ms % 1000
			lines = append(lines, fmt.Sprintf("[%02d:%02d.%03d]%s", mins, secs, millis, txt))
		}
	}
	if len(lines) == 0 {
		return nil
	}
	return []byte(strings.Join(lines, "\n"))
}

func decodeID3LyricsTXXX(payload []byte) []byte {
	if len(payload) < 4 {
		return nil
	}
	enc := payload[0]
	termLen := 1
	if enc == 1 || enc == 2 {
		termLen = 2
	}
	nextNull := skipID3NullTerm(payload, 1, enc)
	descEnd := max(1, nextNull-termLen)
	desc := strings.ToUpper(strings.TrimSpace(decodeID3StringByEnc(enc, payload[1:descEnd])))
	if desc != "LYRICS" && desc != "UNSYNCEDLYRICS" && desc != "LYRIC" {
		return nil
	}
	if nextNull >= len(payload) {
		return nil
	}
	return decodeID3RawOrUTF8(enc, payload[nextNull:])
}

func extractMP4Lyrics(rs io.ReadSeeker, size int64) []byte {
	const maxMoovBytes = 32 * 1024 * 1024
	var pos int64
	for boxes := 0; boxes < 128 && pos+8 <= size; boxes++ {
		if _, err := rs.Seek(pos, io.SeekStart); err != nil {
			break
		}
		var hdr [16]byte
		n, err := io.ReadFull(rs, hdr[:8])
		if err != nil || n < 8 {
			break
		}
		boxSize := int64(binary.BigEndian.Uint32(hdr[:4]))
		boxType := string(hdr[4:8])
		hdrLen := int64(8)
		if boxSize == 1 {
			if _, err := io.ReadFull(rs, hdr[8:16]); err != nil {
				break
			}
			uSize := binary.BigEndian.Uint64(hdr[8:16])
			if uSize > math.MaxInt64 {
				break
			}
			boxSize = int64(uSize)
			hdrLen = 16
		} else if boxSize == 0 {
			boxSize = size - pos
		}
		if boxSize < hdrLen || pos+boxSize > size {
			break
		}
		if boxType == "moov" {
			payloadLen := boxSize - hdrLen
			if payloadLen > 0 && payloadLen <= maxMoovBytes {
				moov := make([]byte, payloadLen)
				if _, err := io.ReadFull(rs, moov); err == nil {
					return extractMoovIlstLyrics(moov)
				}
			}
			return nil
		}
		pos += boxSize
	}
	return nil
}

func extractMoovIlstLyrics(moov []byte) []byte {
	var found []byte
	inspectMeta := func(meta []byte) {
		start := 0
		if len(meta) >= 12 {
			maybe := string(meta[4:8])
			if maybe != "hdlr" && maybe != "ilst" && maybe != "keys" {
				start = 4
			}
		}
		iterBoxes(meta[start:], func(bType string, payload []byte) {
			if bType != "ilst" || len(found) > 0 {
				return
			}
			iterBoxes(payload, func(itemType string, itemPayload []byte) {
				if itemType == "\xa9lyr" && len(found) == 0 {
					if raw := extractIlstData(itemPayload); len(raw) > 0 {
						found = append([]byte(nil), raw...)
					}
				}
			})
		})
	}
	iterBoxes(moov, func(bType string, payload []byte) {
		if len(found) > 0 {
			return
		}
		switch bType {
		case "udta":
			iterBoxes(payload, func(uType string, uPayload []byte) {
				if uType == "meta" && len(found) == 0 {
					inspectMeta(uPayload)
				}
			})
		case "meta":
			inspectMeta(payload)
		}
	})
	return found
}

func extractEBMLLyrics(rs io.ReadSeeker, size int64) []byte {
	headLen := min(size, int64(2*1024*1024))
	buf := make([]byte, headLen)
	n, _ := io.ReadFull(rs, buf)
	buf = buf[:n]
	if len(buf) < 16 || !bytes.Equal(buf[:4], []byte{0x1A, 0x45, 0xDF, 0xA3}) {
		return nil
	}

	var found []byte
	pos := 0
	for pos < len(buf) && len(found) == 0 {
		id, idLen, ok := readEBMLID(buf[pos:])
		if !ok {
			break
		}
		sz, szLen, unknown, ok := readEBMLSize(buf[pos+idLen:])
		if !ok {
			break
		}
		dataStart := pos + idLen + szLen
		if id == 0x18538067 { // Segment
			segEnd := len(buf)
			if !unknown && sz >= 0 && int64(dataStart)+sz < int64(segEnd) {
				segEnd = dataStart + int(sz)
			}
			iterEBML(buf[dataStart:segEnd], func(cid uint32, body []byte) {
				if cid != 0x1254C367 || len(found) > 0 { // Tags
					return
				}
				iterEBML(body, func(tid uint32, tagBody []byte) {
					if tid != 0x7373 || len(found) > 0 {
						return
					}
					iterEBML(tagBody, func(sid uint32, simpleBody []byte) {
						if sid != 0x67C8 || len(found) > 0 {
							return
						}
						var k string
						var v []byte
						iterEBML(simpleBody, func(fid uint32, fbody []byte) {
							if fid == 0x45A3 {
								k = strings.ToUpper(strings.TrimSpace(string(fbody)))
							} else if fid == 0x4487 {
								v = bytes.TrimSpace(fbody)
							}
						})
						if (k == "LYRICS" || k == "UNSYNCEDLYRICS") && len(v) > 0 {
							found = append([]byte(nil), v...)
						}
					})
				})
			})
			break
		}
		if unknown || sz < 0 || int64(dataStart)+sz > int64(len(buf)) {
			break
		}
		pos = dataStart + int(sz)
	}
	return found
}
