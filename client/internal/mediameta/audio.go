package mediameta

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"io"
	"strconv"
	"strings"
	"unicode/utf16"
)

// parseFLAC parses STREAMINFO (exact duration), VORBIS_COMMENT (title/artist/album/year),
// and PICTURE (embedded album cover) blocks from a FLAC stream.
func parseFLAC(rs io.ReadSeeker, size int64, out *Info, coverOut *[]byte) bool {
	var sig [4]byte
	if _, err := io.ReadFull(rs, sig[:]); err != nil || string(sig[:]) != "fLaC" {
		return false
	}
	out.Codec = "FLAC"

	var bestPicScore int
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

		switch blockType {
		case 0: // STREAMINFO (34 bytes)
			if blockLen >= 18 {
				var si [18]byte
				if _, err := io.ReadFull(rs, si[:]); err == nil {
					sampleRate := uint32(si[10])<<12 | uint32(si[11])<<4 | uint32(si[12])>>4
					totalSamples := uint64(si[13]&0x0F)<<32 |
						uint64(si[14])<<24 |
						uint64(si[15])<<16 |
						uint64(si[16])<<8 |
						uint64(si[17])
					if sampleRate > 0 && totalSamples > 0 {
						out.Duration = float64(totalSamples) / float64(sampleRate)
					}
				}
			}
		case 4: // VORBIS_COMMENT
			if blockLen > 0 && blockLen <= 1024*1024 {
				buf := make([]byte, blockLen)
				if _, err := io.ReadFull(rs, buf); err == nil {
					parseVorbisComments(buf, out, coverOut)
				}
			}
		case 6: // PICTURE
			if blockLen > 32 && blockLen <= maxEmbeddedArtBytes+4096 {
				buf := make([]byte, blockLen)
				if _, err := io.ReadFull(rs, buf); err == nil {
					if picType, imgBytes, ok := decodeFLACPictureBlock(buf); ok {
						score := 1
						if picType == 3 { // Front Cover
							score = 10
						}
						if score > bestPicScore {
							bestPicScore = score
							*coverOut = imgBytes
						}
					}
				}
			}
		}

		if isLast {
			break
		}
		if _, err := rs.Seek(nextPos, io.SeekStart); err != nil {
			break
		}
	}
	return true
}

func decodeFLACPictureBlock(buf []byte) (picType uint32, img []byte, ok bool) {
	if len(buf) < 32 {
		return 0, nil, false
	}
	r := bytes.NewReader(buf)
	var pType, mimeLen, descLen, dataLen uint32
	if err := binary.Read(r, binary.BigEndian, &pType); err != nil {
		return 0, nil, false
	}
	if err := binary.Read(r, binary.BigEndian, &mimeLen); err != nil || int(mimeLen) > r.Len() {
		return 0, nil, false
	}
	mimeBytes := make([]byte, mimeLen)
	if _, err := io.ReadFull(r, mimeBytes); err != nil {
		return 0, nil, false
	}
	if strings.TrimSpace(string(mimeBytes)) == "-->" { // URL link, not embedded image
		return 0, nil, false
	}
	if err := binary.Read(r, binary.BigEndian, &descLen); err != nil || int(descLen) > r.Len() {
		return 0, nil, false
	}
	if _, err := r.Seek(int64(descLen)+16, io.SeekCurrent); err != nil { // skip desc + width/height/depth/colors
		return 0, nil, false
	}
	if err := binary.Read(r, binary.BigEndian, &dataLen); err != nil || dataLen == 0 || int(dataLen) > r.Len() || dataLen > maxEmbeddedArtBytes {
		return 0, nil, false
	}
	imgData := make([]byte, dataLen)
	if _, err := io.ReadFull(r, imgData); err != nil {
		return 0, nil, false
	}
	return pType, imgData, true
}

func parseVorbisComments(buf []byte, out *Info, coverOut *[]byte) {
	if len(buf) < 8 {
		return
	}
	pos := 0
	vendorLen := int(binary.LittleEndian.Uint32(buf[pos : pos+4]))
	pos += 4
	if vendorLen < 0 || pos+vendorLen+4 > len(buf) {
		return
	}
	pos += vendorLen
	count := int(binary.LittleEndian.Uint32(buf[pos : pos+4]))
	pos += 4
	if count < 0 || count > 4096 {
		count = min(count, 4096)
	}

	var albumArtist string
	for i := 0; i < count && pos+4 <= len(buf); i++ {
		cLen := int(binary.LittleEndian.Uint32(buf[pos : pos+4]))
		pos += 4
		if cLen < 0 || pos+cLen > len(buf) {
			break
		}
		raw := string(buf[pos : pos+cLen])
		pos += cLen
		eq := strings.IndexByte(raw, '=')
		if eq <= 0 {
			continue
		}
		key := strings.ToUpper(strings.TrimSpace(raw[:eq]))
		val := strings.TrimSpace(raw[eq+1:])
		if val == "" {
			continue
		}
		switch key {
		case "TITLE":
			if out.Title == "" {
				out.Title = val
			}
		case "ARTIST":
			if out.Artist == "" {
				out.Artist = val
			}
		case "ALBUMARTIST", "ALBUM ARTIST":
			if albumArtist == "" {
				albumArtist = val
			}
		case "ALBUM":
			if out.Album == "" {
				out.Album = val
			}
		case "DATE", "YEAR", "ORIGINALDATE":
			if out.Year == 0 {
				out.Year = parseLeadingYear(val)
			}
		case "METADATA_BLOCK_PICTURE":
			if len(*coverOut) == 0 && len(val) <= maxEmbeddedArtBytes*2 {
				if rawPic, err := base64.StdEncoding.DecodeString(val); err == nil {
					if _, imgBytes, ok := decodeFLACPictureBlock(rawPic); ok {
						*coverOut = imgBytes
					}
				}
			}
		}
	}
	if out.Artist == "" && albumArtist != "" {
		out.Artist = albumArtist
	}
}

// parseWAV parses RIFF/WAVE PCM/Float headers for exact duration and optional trailing ID3v2 tags.
func parseWAV(rs io.ReadSeeker, size int64, out *Info, coverOut *[]byte) bool {
	var hdr [12]byte
	if _, err := io.ReadFull(rs, hdr[:]); err != nil {
		return false
	}
	if string(hdr[:4]) != "RIFF" || string(hdr[8:12]) != "WAVE" {
		return false
	}
	out.Codec = "WAV"

	var byteRate uint32
	var dataBytes uint32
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
		switch id {
		case "fmt ":
			if cSize >= 16 {
				var fmtBuf [16]byte
				if _, err := io.ReadFull(rs, fmtBuf[:]); err == nil {
					byteRate = binary.LittleEndian.Uint32(fmtBuf[8:12])
				}
			}
		case "data":
			dataBytes = cSize
		case "id3 ":
			if cSize > 10 && int64(cSize) <= maxEmbeddedArtBytes+65536 && curPos+int64(cSize) <= size {
				parseID3v2At(rs, curPos, out, coverOut)
			}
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
	if byteRate > 0 && dataBytes > 0 {
		out.Duration = float64(dataBytes) / float64(byteRate)
	}
	return true
}

// parseOgg parses Ogg Opus and Ogg Vorbis streams for Vorbis comments, embedded cover art, and granule duration.
func parseOgg(rs io.ReadSeeker, size int64, out *Info, coverOut *[]byte) bool {
	headLen := min(size, 512*1024)
	head := make([]byte, headLen)
	n, _ := io.ReadFull(rs, head)
	head = head[:n]
	if len(head) < 28 || string(head[:4]) != "OggS" {
		return false
	}

	var sampleRate uint32
	var preSkip uint64
	isOpus := false

	// Reassemble initial packets across Ogg pages to parse identification + comment packets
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
				break
			}
			packet.Write(head[dataPos : dataPos+int(segLen)])
			dataPos += int(segLen)
			if segLen < 255 {
				pkt := packet.Bytes()
				packetsParsed++
				if bytes.HasPrefix(pkt, []byte("OpusHead")) && len(pkt) >= 19 {
					isOpus = true
					out.Codec = "Opus"
					sampleRate = 48000
					preSkip = uint64(binary.LittleEndian.Uint16(pkt[10:12]))
				} else if bytes.HasPrefix(pkt, []byte("OpusTags")) {
					parseVorbisComments(pkt[8:], out, coverOut)
				} else if len(pkt) >= 16 && pkt[0] == 0x01 && string(pkt[1:7]) == "vorbis" {
					out.Codec = "Vorbis"
					sampleRate = binary.LittleEndian.Uint32(pkt[12:16])
				} else if len(pkt) >= 7 && pkt[0] == 0x03 && string(pkt[1:7]) == "vorbis" {
					parseVorbisComments(pkt[7:], out, coverOut)
				}
				packet.Reset()
			}
		}
		pos = dataPos
	}
	if out.Codec == "" {
		out.Codec = "Ogg"
	}

	// Read last 64 KiB to locate final OggS page granule position for exact duration
	if sampleRate > 0 {
		tailSize := min(size, int64(64*1024))
		if _, err := rs.Seek(size-tailSize, io.SeekStart); err == nil {
			tail := make([]byte, tailSize)
			tn, _ := io.ReadFull(rs, tail)
			tail = tail[:tn]
			for i := len(tail) - 27; i >= 0; i-- {
				if tail[i] == 'O' && string(tail[i:i+4]) == "OggS" {
					granule := binary.LittleEndian.Uint64(tail[i+6 : i+14])
					if granule > preSkip && granule != ^uint64(0) {
						out.Duration = float64(granule-preSkip) / float64(sampleRate)
						break
					}
				}
			}
		}
	}
	_ = isOpus
	return true
}

// parseMP3 parses ID3v2.2/2.3/2.4 tags + APIC cover art and estimates/computes MPEG audio duration
// from Xing/Info/VBRI headers or CBR frame bitrates.
func parseMP3(rs io.ReadSeeker, size int64, out *Info, coverOut *[]byte) bool {
	audioOffset := parseID3v2At(rs, 0, out, coverOut)
	if audioOffset < 0 {
		audioOffset = 0
	}
	if audioOffset >= size {
		return out.Title != "" || out.Artist != "" || len(*coverOut) > 0
	}
	if _, err := rs.Seek(audioOffset, io.SeekStart); err != nil {
		return false
	}

	scanBuf := make([]byte, min(int64(32768), size-audioOffset))
	n, _ := io.ReadFull(rs, scanBuf)
	scanBuf = scanBuf[:n]

	framePos := -1
	for i := 0; i+4 <= len(scanBuf); i++ {
		if isMPEGSync(scanBuf[i : i+2]) {
			if _, _, _, fLen, ok := parseMPEGFrameHeader(scanBuf[i : i+4]); ok && fLen > 0 {
				framePos = i
				break
			}
		}
	}
	if framePos < 0 && audioOffset == 0 {
		return false
	}
	out.Codec = "MP3"

	if framePos >= 0 && out.Duration <= 0 {
		frame := scanBuf[framePos:]
		sampleRate, bitrateKbps, samplesPerFrame, _, ok := parseMPEGFrameHeader(frame[:4])
		if ok && sampleRate > 0 {
			// Check for Xing / Info VBR frame count header inside the first frame
			if idx := bytes.Index(frame[:min(len(frame), 256)], []byte("Xing")); idx >= 0 {
				if frames := readXingTotalFrames(frame[idx:]); frames > 0 {
					out.Duration = float64(uint64(frames)*uint64(samplesPerFrame)) / float64(sampleRate)
				}
			} else if idx := bytes.Index(frame[:min(len(frame), 256)], []byte("Info")); idx >= 0 {
				if frames := readXingTotalFrames(frame[idx:]); frames > 0 {
					out.Duration = float64(uint64(frames)*uint64(samplesPerFrame)) / float64(sampleRate)
				}
			} else if idx := bytes.Index(frame[:min(len(frame), 256)], []byte("VBRI")); idx >= 0 && idx+18 <= len(frame) {
				frames := binary.BigEndian.Uint32(frame[idx+14 : idx+18])
				if frames > 0 {
					out.Duration = float64(uint64(frames)*uint64(samplesPerFrame)) / float64(sampleRate)
				}
			}
			// Fallback to CBR stream size / bitrate
			if out.Duration <= 0 && bitrateKbps > 0 {
				audioBytes := size - (audioOffset + int64(framePos))
				if audioBytes > 128 {
					out.Duration = float64(audioBytes*8) / float64(bitrateKbps*1000)
				}
			}
		}
	}
	return true
}

func readXingTotalFrames(b []byte) uint32 {
	if len(b) < 12 {
		return 0
	}
	flags := binary.BigEndian.Uint32(b[4:8])
	if (flags & 0x01) == 0 {
		return 0
	}
	return binary.BigEndian.Uint32(b[8:12])
}

func parseMPEGFrameHeader(h []byte) (sampleRate int, bitrateKbps int, samplesPerFrame int, frameLen int, ok bool) {
	if len(h) < 4 || !isMPEGSync(h[:2]) {
		return 0, 0, 0, 0, false
	}
	versionBits := (h[1] >> 3) & 0x03 // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
	layerBits := (h[1] >> 1) & 0x03   // 1=Layer III
	bitrateIdx := (h[2] >> 4) & 0x0F
	srIdx := (h[2] >> 2) & 0x03
	padding := int((h[2] >> 1) & 0x01)
	if versionBits == 1 || layerBits != 1 || bitrateIdx == 0 || bitrateIdx == 15 || srIdx == 3 {
		return 0, 0, 0, 0, false
	}

	srTable := [3]int{44100, 48000, 32000}
	sampleRate = srTable[srIdx]
	if versionBits == 2 {
		sampleRate /= 2
	} else if versionBits == 0 {
		sampleRate /= 4
	}

	if versionBits == 3 { // MPEG1 Layer III
		br := [16]int{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}
		bitrateKbps = br[bitrateIdx]
		samplesPerFrame = 1152
		frameLen = (144*bitrateKbps*1000)/sampleRate + padding
	} else { // MPEG2 / 2.5 Layer III
		br := [16]int{0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}
		bitrateKbps = br[bitrateIdx]
		samplesPerFrame = 576
		frameLen = (72*bitrateKbps*1000)/sampleRate + padding
	}
	return sampleRate, bitrateKbps, samplesPerFrame, frameLen, true
}

func parseID3v2At(rs io.ReadSeeker, startOffset int64, out *Info, coverOut *[]byte) int64 {
	if _, err := rs.Seek(startOffset, io.SeekStart); err != nil {
		return -1
	}
	var hdr [10]byte
	if _, err := io.ReadFull(rs, hdr[:]); err != nil || string(hdr[:3]) != "ID3" {
		return -1
	}
	ver := hdr[3]
	flags := hdr[5]
	tagSize := decodeSynchsafe32(hdr[6:10])
	if tagSize <= 0 {
		return startOffset + 10
	}
	readLimit := min(int64(tagSize), int64(maxEmbeddedArtBytes+512*1024))
	tagBuf := make([]byte, readLimit)
	n, _ := io.ReadFull(rs, tagBuf)
	tagBuf = tagBuf[:n]

	if (flags&0x80) != 0 && ver <= 3 {
		tagBuf = removeUnsync(tagBuf)
	}

	pos := 0
	// Skip ID3v2 extended header if present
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

	var bestPicScore int
	var albumArtist string

	for pos < len(tagBuf) {
		var frameID string
		var frameSize int
		var frameFlags byte
		if ver == 2 {
			if pos+6 > len(tagBuf) {
				break
			}
			if tagBuf[pos] == 0 {
				break
			}
			frameID = string(tagBuf[pos : pos+3])
			frameSize = int(tagBuf[pos+3])<<16 | int(tagBuf[pos+4])<<8 | int(tagBuf[pos+5])
			pos += 6
		} else {
			if pos+10 > len(tagBuf) {
				break
			}
			if tagBuf[pos] == 0 {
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
		if ver == 4 && (frameFlags&0x01) != 0 && len(payload) >= 4 { // data length indicator
			payload = payload[4:]
		}

		switch frameID {
		case "TIT2", "TT2":
			if out.Title == "" {
				out.Title = decodeID3Text(payload)
			}
		case "TPE1", "TP1":
			if out.Artist == "" {
				out.Artist = decodeID3Text(payload)
			}
		case "TPE2", "TP2":
			if albumArtist == "" {
				albumArtist = decodeID3Text(payload)
			}
		case "TALB", "TAL":
			if out.Album == "" {
				out.Album = decodeID3Text(payload)
			}
		case "TYER", "TDRC", "TYE":
			if out.Year == 0 {
				out.Year = parseLeadingYear(decodeID3Text(payload))
			}
		case "TLEN", "TLE":
			if out.Duration <= 0 {
				if ms, err := strconv.ParseFloat(strings.TrimSpace(decodeID3Text(payload)), 64); err == nil && ms > 0 {
					out.Duration = ms / 1000.0
				}
			}
		case "APIC", "PIC":
			picType, img, ok := decodeID3APIC(payload, ver == 2)
			if ok {
				score := 1
				if picType == 3 {
					score = 10
				}
				if score > bestPicScore {
					bestPicScore = score
					*coverOut = img
				}
			}
		}
	}
	if out.Artist == "" && albumArtist != "" {
		out.Artist = albumArtist
	}
	return startOffset + 10 + int64(tagSize)
}

func decodeSynchsafe32(b []byte) int32 {
	return int32(b[0]&0x7F)<<21 | int32(b[1]&0x7F)<<14 | int32(b[2]&0x7F)<<7 | int32(b[3]&0x7F)
}

func removeUnsync(b []byte) []byte {
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); i++ {
		out = append(out, b[i])
		if b[i] == 0xFF && i+1 < len(b) && b[i+1] == 0x00 {
			i++
		}
	}
	return out
}

func decodeID3Text(payload []byte) string {
	if len(payload) < 2 {
		return ""
	}
	enc := payload[0]
	body := payload[1:]
	return decodeID3StringByEnc(enc, body)
}

func decodeID3StringByEnc(enc byte, body []byte) string {
	switch enc {
	case 0: // ISO-8859-1 (also gracefully preserve valid UTF-8 if taggers wrote UTF-8 with enc=0)
		trimmed := bytes.TrimRight(body, "\x00")
		if idx := bytes.IndexByte(trimmed, 0); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		if isValidNonASCIIUTF8(trimmed) {
			return string(trimmed)
		}
		runes := make([]rune, len(trimmed))
		for i, c := range trimmed {
			runes[i] = rune(c)
		}
		return string(runes)
	case 1: // UTF-16 with BOM
		return decodeUTF16Bytes(body, true)
	case 2: // UTF-16BE without BOM
		return decodeUTF16Bytes(body, false)
	case 3: // UTF-8
		trimmed := bytes.TrimRight(body, "\x00")
		if idx := bytes.IndexByte(trimmed, 0); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		return string(trimmed)
	default:
		return string(bytes.TrimRight(body, "\x00"))
	}
}

func isValidNonASCIIUTF8(b []byte) bool {
	hasHigh := false
	for _, c := range b {
		if c >= 0x80 {
			hasHigh = true
			break
		}
	}
	if !hasHigh {
		return true
	}
	return len(strings.ToValidUTF8(string(b), "")) == len(b)
}

func decodeUTF16Bytes(b []byte, hasBOM bool) string {
	if len(b) < 2 {
		return ""
	}
	littleEndian := true
	if hasBOM {
		if b[0] == 0xFE && b[1] == 0xFF {
			littleEndian = false
			b = b[2:]
		} else if b[0] == 0xFF && b[1] == 0xFE {
			littleEndian = true
			b = b[2:]
		}
	} else {
		littleEndian = false
	}
	u16 := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		var v uint16
		if littleEndian {
			v = binary.LittleEndian.Uint16(b[i : i+2])
		} else {
			v = binary.BigEndian.Uint16(b[i : i+2])
		}
		if v == 0 {
			break
		}
		u16 = append(u16, v)
	}
	return string(utf16.Decode(u16))
}

func decodeID3APIC(payload []byte, isV22 bool) (picType byte, img []byte, ok bool) {
	if len(payload) < 8 {
		return 0, nil, false
	}
	enc := payload[0]
	pos := 1
	if isV22 {
		if pos+3 >= len(payload) {
			return 0, nil, false
		}
		fmtStr := strings.ToUpper(string(payload[pos : pos+3]))
		if fmtStr == "-->" {
			return 0, nil, false
		}
		pos += 3
	} else {
		nul := bytes.IndexByte(payload[pos:], 0)
		if nul < 0 {
			return 0, nil, false
		}
		mimeStr := string(payload[pos : pos+nul])
		if strings.TrimSpace(mimeStr) == "-->" {
			return 0, nil, false
		}
		pos += nul + 1
	}
	if pos >= len(payload) {
		return 0, nil, false
	}
	picType = payload[pos]
	pos++

	// Skip null-terminated description according to text encoding
	if enc == 1 || enc == 2 {
		for pos+1 < len(payload) {
			if payload[pos] == 0 && payload[pos+1] == 0 {
				pos += 2
				break
			}
			pos += 2
		}
	} else {
		nul := bytes.IndexByte(payload[pos:], 0)
		if nul < 0 {
			return 0, nil, false
		}
		pos += nul + 1
	}
	if pos >= len(payload) || len(payload)-pos > maxEmbeddedArtBytes {
		return 0, nil, false
	}
	imgCopy := append([]byte(nil), payload[pos:]...)
	return picType, imgCopy, true
}

func parseLeadingYear(s string) int {
	s = strings.TrimSpace(s)
	if len(s) >= 4 {
		if y, err := strconv.Atoi(s[:4]); err == nil && y >= 1000 && y <= 2999 {
			return y
		}
	}
	return 0
}
