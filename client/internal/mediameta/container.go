package mediameta

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"
	"strings"
)

// parseMP4 walks ISO-BMFF (MP4 / M4A / MOV) boxes via Seek so large >1 GiB videos
// with `moov` placed at the end of the file only read the compact `moov` atom.
func parseMP4(rs io.ReadSeeker, size int64, out *Info, coverOut *[]byte) bool {
	const maxMoovBytes = 32 * 1024 * 1024
	var pos int64
	var foundBox bool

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
		if boxType == "ftyp" || boxType == "moov" || boxType == "mdat" {
			foundBox = true
		}

		if boxType == "moov" {
			payloadLen := boxSize - hdrLen
			if payloadLen > 0 && payloadLen <= maxMoovBytes {
				moovBuf := make([]byte, payloadLen)
				if _, err := io.ReadFull(rs, moovBuf); err == nil {
					parseMoovBuffer(moovBuf, out, coverOut)
					return true
				}
			}
			break
		}
		pos += boxSize
	}
	return foundBox && !out.IsEmpty()
}

type mp4TrackInfo struct {
	handlerType string
	width       int
	height      int
	codec       string
	duration    float64
}

func iterBoxes(buf []byte, fn func(boxType string, payload []byte)) {
	pos := 0
	for pos+8 <= len(buf) {
		bSize := int(binary.BigEndian.Uint32(buf[pos : pos+4]))
		bType := string(buf[pos+4 : pos+8])
		hdr := 8
		if bSize == 1 {
			if pos+16 > len(buf) {
				break
			}
			u := binary.BigEndian.Uint64(buf[pos+8 : pos+16])
			if u > uint64(len(buf)-pos) {
				break
			}
			bSize = int(u)
			hdr = 16
		} else if bSize == 0 {
			bSize = len(buf) - pos
		}
		if bSize < hdr || pos+bSize > len(buf) {
			break
		}
		fn(bType, buf[pos+hdr:pos+bSize])
		pos += bSize
	}
}

func parseMoovBuffer(moov []byte, out *Info, coverOut *[]byte) {
	var videoTrack *mp4TrackInfo
	var audioTrack *mp4TrackInfo

	iterBoxes(moov, func(bType string, payload []byte) {
		switch bType {
		case "mvhd":
			if d := parseMvhdDuration(payload); d > 0 {
				out.Duration = d
			}
		case "trak":
			tr := parseTrakBox(payload)
			if tr.handlerType == "vide" && (videoTrack == nil || (tr.width*tr.height > videoTrack.width*videoTrack.height)) {
				cp := tr
				videoTrack = &cp
			} else if tr.handlerType == "soun" && audioTrack == nil {
				cp := tr
				audioTrack = &cp
			}
		case "udta":
			parseUdtaBox(payload, out, coverOut)
		case "meta":
			parseMP4MetaBox(payload, out, coverOut)
		}
	})

	if videoTrack != nil {
		if videoTrack.width > 0 && videoTrack.height > 0 {
			out.Width = videoTrack.width
			out.Height = videoTrack.height
		}
		if videoTrack.codec != "" {
			out.Codec = videoTrack.codec
		}
		if out.Duration <= 0 && videoTrack.duration > 0 {
			out.Duration = videoTrack.duration
		}
	} else if audioTrack != nil {
		if audioTrack.codec != "" {
			out.Codec = audioTrack.codec
		}
		if out.Duration <= 0 && audioTrack.duration > 0 {
			out.Duration = audioTrack.duration
		}
	}
}

func parseMvhdDuration(b []byte) float64 {
	if len(b) < 20 {
		return 0
	}
	ver := b[0]
	if ver == 1 {
		if len(b) < 32 {
			return 0
		}
		timescale := binary.BigEndian.Uint32(b[20:24])
		dur := binary.BigEndian.Uint64(b[24:32])
		if timescale > 0 && dur > 0 && dur != ^uint64(0) {
			return float64(dur) / float64(timescale)
		}
	} else if ver == 0 {
		timescale := binary.BigEndian.Uint32(b[12:16])
		dur := binary.BigEndian.Uint32(b[16:20])
		if timescale > 0 && dur > 0 && dur != ^uint32(0) {
			return float64(dur) / float64(timescale)
		}
	}
	return 0
}

func parseTrakBox(trak []byte) mp4TrackInfo {
	var tr mp4TrackInfo
	var rotated90 bool

	iterBoxes(trak, func(bType string, payload []byte) {
		switch bType {
		case "tkhd":
			ver := byte(0)
			if len(payload) > 0 {
				ver = payload[0]
			}
			wOff := 76
			matrixOff := 40
			if ver == 1 {
				wOff = 88
				matrixOff = 52
			}
			if len(payload) >= wOff+8 {
				wFixed := binary.BigEndian.Uint32(payload[wOff : wOff+4])
				hFixed := binary.BigEndian.Uint32(payload[wOff+4 : wOff+8])
				tr.width = int(wFixed >> 16)
				tr.height = int(hFixed >> 16)
				// Check 3x3 fixed-point matrix [a b u; c d v; x y w]: when a==0 && d==0 && b!=0 && c!=0, video is rotated 90°/270°
				if len(payload) >= matrixOff+36 {
					a := int32(binary.BigEndian.Uint32(payload[matrixOff : matrixOff+4]))
					b := int32(binary.BigEndian.Uint32(payload[matrixOff+4 : matrixOff+8]))
					c := int32(binary.BigEndian.Uint32(payload[matrixOff+12 : matrixOff+16]))
					d := int32(binary.BigEndian.Uint32(payload[matrixOff+16 : matrixOff+20]))
					if a == 0 && d == 0 && b != 0 && c != 0 {
						rotated90 = true
					}
				}
			}
		case "mdia":
			iterBoxes(payload, func(mType string, mPayload []byte) {
				switch mType {
				case "mdhd":
					if d := parseMvhdDuration(mPayload); d > 0 {
						tr.duration = d
					}
				case "hdlr":
					if len(mPayload) >= 12 {
						tr.handlerType = string(mPayload[8:12])
					}
				case "minf":
					iterBoxes(mPayload, func(miType string, miPayload []byte) {
						if miType == "stbl" {
							iterBoxes(miPayload, func(sType string, sPayload []byte) {
								if sType == "stsd" && len(sPayload) >= 16 {
									fourcc := string(sPayload[12:16])
									tr.codec = mapMP4Codec(fourcc)
									// Prefer coded sample entry width/height if tkhd was 0
									if tr.handlerType == "vide" && (tr.width == 0 || tr.height == 0) && len(sPayload) >= 44 {
										tr.width = int(binary.BigEndian.Uint16(sPayload[40:42]))
										tr.height = int(binary.BigEndian.Uint16(sPayload[42:44]))
									}
								}
							})
						}
					})
				}
			})
		}
	})

	if rotated90 && tr.width > 0 && tr.height > 0 {
		tr.width, tr.height = tr.height, tr.width
	}
	return tr
}

func mapMP4Codec(fourcc string) string {
	switch strings.ToLower(strings.TrimSpace(fourcc)) {
	case "avc1", "avc3":
		return "H.264"
	case "hvc1", "hev1":
		return "HEVC"
	case "av01":
		return "AV1"
	case "vp09":
		return "VP9"
	case "vp08":
		return "VP8"
	case "mp4v":
		return "MPEG-4"
	case "mp4a":
		return "AAC"
	case "alac":
		return "ALAC"
	case "flac":
		return "FLAC"
	case "opus":
		return "Opus"
	case "ac-3":
		return "AC-3"
	case "ec-3":
		return "E-AC-3"
	default:
		return ""
	}
}

func parseUdtaBox(udta []byte, out *Info, coverOut *[]byte) {
	iterBoxes(udta, func(bType string, payload []byte) {
		if bType == "meta" {
			parseMP4MetaBox(payload, out, coverOut)
		}
	})
}

func parseMP4MetaBox(meta []byte, out *Info, coverOut *[]byte) {
	// FullBox `meta` normally starts with 4-byte version/flags before child boxes; some encoders omit the 4 bytes.
	start := 0
	if len(meta) >= 12 {
		maybeType := string(meta[4:8])
		if maybeType != "hdlr" && maybeType != "ilst" && maybeType != "keys" {
			start = 4
		}
	}
	var albumArtist string
	iterBoxes(meta[start:], func(bType string, payload []byte) {
		if bType != "ilst" {
			return
		}
		iterBoxes(payload, func(itemType string, itemPayload []byte) {
			switch itemType {
			case "\xa9nam":
				if out.Title == "" {
					out.Title = extractIlstText(itemPayload)
				}
			case "\xa9ART":
				if out.Artist == "" {
					out.Artist = extractIlstText(itemPayload)
				}
			case "aART":
				if albumArtist == "" {
					albumArtist = extractIlstText(itemPayload)
				}
			case "\xa9alb":
				if out.Album == "" {
					out.Album = extractIlstText(itemPayload)
				}
			case "\xa9day":
				if out.Year == 0 {
					out.Year = parseLeadingYear(extractIlstText(itemPayload))
				}
			case "covr":
				if len(*coverOut) == 0 {
					if img := extractIlstData(itemPayload); len(img) > 0 && len(img) <= maxEmbeddedArtBytes {
						*coverOut = append([]byte(nil), img...)
					}
				}
			}
		})
	})
	if out.Artist == "" && albumArtist != "" {
		out.Artist = albumArtist
	}
}

func extractIlstData(itemPayload []byte) []byte {
	var found []byte
	iterBoxes(itemPayload, func(bType string, payload []byte) {
		if bType == "data" && len(payload) > 8 && found == nil {
			found = payload[8:]
		}
	})
	return found
}

func extractIlstText(itemPayload []byte) string {
	raw := extractIlstData(itemPayload)
	if len(raw) == 0 {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

// parseEBML parses Matroska (.mkv / .mka) and WebM (.webm) headers for duration,
// video dimensions, codec, tags (TITLE/ARTIST/ALBUM), and attached cover images.
func parseEBML(rs io.ReadSeeker, size int64, out *Info, coverOut *[]byte) bool {
	headLen := min(size, int64(2*1024*1024))
	buf := make([]byte, headLen)
	n, _ := io.ReadFull(rs, buf)
	buf = buf[:n]
	if len(buf) < 16 || !bytes.Equal(buf[:4], []byte{0x1A, 0x45, 0xDF, 0xA3}) {
		return false
	}

	pos := 0
	for pos < len(buf) {
		id, idLen, ok := readEBMLID(buf[pos:])
		if !ok {
			break
		}
		sz, szLen, unknown, ok := readEBMLSize(buf[pos+idLen:])
		if !ok {
			break
		}
		dataStart := pos + idLen + szLen
		if id == 0x18538067 { // Segment (descend into children instead of skipping whole file)
			segEnd := len(buf)
			if !unknown && sz >= 0 && int64(dataStart)+sz < int64(segEnd) {
				segEnd = dataStart + int(sz)
			}
			parseMKVSegment(buf[dataStart:segEnd], out, coverOut)
			return true
		}
		if unknown || sz < 0 || int64(dataStart)+sz > int64(len(buf)) {
			break
		}
		pos = dataStart + int(sz)
	}
	return !out.IsEmpty()
}

func parseMKVSegment(seg []byte, out *Info, coverOut *[]byte) {
	tsScale := float64(1_000_000) // default 1ms in nanoseconds
	var rawDuration float64

	iterEBML(seg, func(id uint32, body []byte) {
		switch id {
		case 0x1549A966: // Info
			iterEBML(body, func(cid uint32, cbody []byte) {
				switch cid {
				case 0x2AD7B1: // TimestampScale
					if v := readEBMLUint(cbody); v > 0 {
						tsScale = float64(v)
					}
				case 0x4489: // Duration (float)
					rawDuration = readEBMLFloat(cbody)
				case 0x7BA9: // Title
					if out.Title == "" {
						out.Title = strings.TrimSpace(string(cbody))
					}
				}
			})
		case 0x1654AE6B: // Tracks
			iterEBML(body, func(tid uint32, tbody []byte) {
				if tid != 0xAE { // TrackEntry
					return
				}
				var trackType uint64
				var codecID string
				var pw, ph int
				iterEBML(tbody, func(fid uint32, fbody []byte) {
					switch fid {
					case 0x83: // TrackType (1=video, 2=audio)
						trackType = readEBMLUint(fbody)
					case 0x86: // CodecID
						codecID = mapMKVCodec(string(fbody))
					case 0xE0: // Video
						iterEBML(fbody, func(vid uint32, vbody []byte) {
							if vid == 0xB0 {
								pw = int(readEBMLUint(vbody))
							} else if vid == 0xBA {
								ph = int(readEBMLUint(vbody))
							}
						})
					}
				})
				if trackType == 1 {
					if pw > 0 && ph > 0 && out.Width == 0 {
						out.Width = pw
						out.Height = ph
					}
					if codecID != "" {
						out.Codec = codecID
					}
				} else if trackType == 2 && out.Codec == "" && codecID != "" {
					out.Codec = codecID
				}
			})
		case 0x1254C367: // Tags
			parseMKVTags(body, out)
		case 0x1941A469: // Attachments
			parseMKVAttachments(body, coverOut)
		}
	})

	if rawDuration > 0 && tsScale > 0 {
		out.Duration = (rawDuration * tsScale) / 1e9
	}
}

func parseMKVTags(body []byte, out *Info) {
	iterEBML(body, func(id uint32, tagBody []byte) {
		if id != 0x7373 { // Tag
			return
		}
		iterEBML(tagBody, func(cid uint32, simpleBody []byte) {
			if cid != 0x67C8 { // SimpleTag
				return
			}
			var k, v string
			iterEBML(simpleBody, func(sid uint32, sbody []byte) {
				if sid == 0x45A3 {
					k = strings.ToUpper(strings.TrimSpace(string(sbody)))
				} else if sid == 0x4487 {
					v = strings.TrimSpace(string(sbody))
				}
			})
			switch k {
			case "TITLE":
				if out.Title == "" {
					out.Title = v
				}
			case "ARTIST", "ALBUM_ARTIST":
				if out.Artist == "" {
					out.Artist = v
				}
			case "ALBUM":
				if out.Album == "" {
					out.Album = v
				}
			case "DATE_RELEASED", "DATE_RECORDED", "YEAR":
				if out.Year == 0 {
					out.Year = parseLeadingYear(v)
				}
			}
		})
	})
}

func parseMKVAttachments(body []byte, coverOut *[]byte) {
	if len(*coverOut) > 0 {
		return
	}
	iterEBML(body, func(id uint32, attBody []byte) {
		if id != 0x61A7 || len(*coverOut) > 0 { // AttachedFile
			return
		}
		var fileName, mimeType string
		var fileData []byte
		iterEBML(attBody, func(fid uint32, fbody []byte) {
			switch fid {
			case 0x466E:
				fileName = strings.ToLower(strings.TrimSpace(string(fbody)))
			case 0x4660:
				mimeType = strings.ToLower(strings.TrimSpace(string(fbody)))
			case 0x465C:
				if len(fbody) <= maxEmbeddedArtBytes {
					fileData = fbody
				}
			}
		})
		if len(fileData) > 0 && (strings.HasPrefix(mimeType, "image/") || strings.Contains(fileName, "cover")) {
			*coverOut = append([]byte(nil), fileData...)
		}
	})
}

func mapMKVCodec(id string) string {
	switch strings.TrimSpace(id) {
	case "V_MPEG4/ISO/AVC":
		return "H.264"
	case "V_MPEGH/ISO/HEVC":
		return "HEVC"
	case "V_AV1":
		return "AV1"
	case "V_VP9":
		return "VP9"
	case "V_VP8":
		return "VP8"
	case "A_OPUS":
		return "Opus"
	case "A_VORBIS":
		return "Vorbis"
	case "A_FLAC":
		return "FLAC"
	case "A_AAC":
		return "AAC"
	case "A_AC3":
		return "AC-3"
	case "A_EAC3":
		return "E-AC-3"
	default:
		return ""
	}
}

func iterEBML(buf []byte, fn func(id uint32, body []byte)) {
	pos := 0
	for pos < len(buf) {
		id, idLen, ok := readEBMLID(buf[pos:])
		if !ok {
			break
		}
		sz, szLen, unknown, ok := readEBMLSize(buf[pos+idLen:])
		if !ok {
			break
		}
		dataStart := pos + idLen + szLen
		if unknown || sz < 0 {
			break
		}
		if int64(dataStart)+sz > int64(len(buf)) {
			// For truncated top-level master elements (like Tracks/Tags inside head window), still inspect available prefix if master
			if id == 0x1654AE6B || id == 0x1549A966 || id == 0x1254C367 {
				fn(id, buf[dataStart:])
			}
			break
		}
		fn(id, buf[dataStart:dataStart+int(sz)])
		pos = dataStart + int(sz)
	}
}

func readEBMLID(b []byte) (uint32, int, bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false
	}
	first := b[0]
	length := 0
	for i := 0; i < 4; i++ {
		if (first & (0x80 >> i)) != 0 {
			length = i + 1
			break
		}
	}
	if length == 0 || len(b) < length {
		return 0, 0, false
	}
	var id uint32
	for i := 0; i < length; i++ {
		id = (id << 8) | uint32(b[i])
	}
	return id, length, true
}

func readEBMLSize(b []byte) (size int64, length int, unknown bool, ok bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false, false
	}
	first := b[0]
	for i := 0; i < 8; i++ {
		mask := byte(0x80 >> i)
		if (first & mask) != 0 {
			length = i + 1
			if len(b) < length {
				return 0, 0, false, false
			}
			val := uint64(first & (mask - 1))
			allOnes := (first & (mask - 1)) == (mask - 1)
			for j := 1; j < length; j++ {
				val = (val << 8) | uint64(b[j])
				if b[j] != 0xFF {
					allOnes = false
				}
			}
			if allOnes {
				return 0, length, true, true
			}
			if val > math.MaxInt64 {
				return 0, 0, false, false
			}
			return int64(val), length, false, true
		}
	}
	return 0, 0, false, false
}

func readEBMLUint(b []byte) uint64 {
	if len(b) == 0 || len(b) > 8 {
		return 0
	}
	var v uint64
	for _, c := range b {
		v = (v << 8) | uint64(c)
	}
	return v
}

func readEBMLFloat(b []byte) float64 {
	if len(b) == 4 {
		return float64(math.Float32frombits(binary.BigEndian.Uint32(b)))
	}
	if len(b) == 8 {
		return math.Float64frombits(binary.BigEndian.Uint64(b))
	}
	return 0
}
