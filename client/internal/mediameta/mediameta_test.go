package mediameta

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"io"
	"math"
	"testing"
	"unicode/utf16"
)

func sampleCoverPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{
				R: uint8((x * 255) / max(1, w)),
				G: uint8((y * 255) / max(1, h)),
				B: 180,
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestInspectFLACWithVorbisCommentsAndEmbeddedCover(t *testing.T) {
	coverPNG := sampleCoverPNG(t, 640, 640)

	var flac bytes.Buffer
	flac.WriteString("fLaC")

	// Block 0: STREAMINFO (34 bytes) -> 48000 Hz, 48000 * 215 = 10,320,000 samples (215.0s)
	var si [34]byte
	var sr uint32 = 48000
	var totalSamples uint64 = 48000 * 215
	si[10] = byte(sr >> 12)
	si[11] = byte(sr >> 4)
	si[12] = byte((sr&0x0F)<<4) | byte(2<<1) // 2 channels
	si[13] = byte((totalSamples >> 32) & 0x0F)
	si[14] = byte(totalSamples >> 24)
	si[15] = byte(totalSamples >> 16)
	si[16] = byte(totalSamples >> 8)
	si[17] = byte(totalSamples)
	flac.Write([]byte{0x00, 0x00, 0x00, 34})
	flac.Write(si[:])

	// Block 4: VORBIS_COMMENT
	var vc bytes.Buffer
	_ = binary.Write(&vc, binary.LittleEndian, uint32(3))
	vc.WriteString("tcd")
	tags := []string{
		"TITLE=Merry Christmas Mr. Lawrence",
		"ARTIST=坂本龍一",
		"ALBUM=1996",
		"DATE=1996-05-17",
	}
	_ = binary.Write(&vc, binary.LittleEndian, uint32(len(tags)))
	for _, tg := range tags {
		_ = binary.Write(&vc, binary.LittleEndian, uint32(len(tg)))
		vc.WriteString(tg)
	}
	vcBytes := vc.Bytes()
	flac.Write([]byte{0x04, byte(len(vcBytes) >> 16), byte(len(vcBytes) >> 8), byte(len(vcBytes))})
	flac.Write(vcBytes)

	// Block 6 (last): PICTURE (type=3 Front Cover)
	var pic bytes.Buffer
	_ = binary.Write(&pic, binary.BigEndian, uint32(3)) // Front Cover
	_ = binary.Write(&pic, binary.BigEndian, uint32(len("image/png")))
	pic.WriteString("image/png")
	_ = binary.Write(&pic, binary.BigEndian, uint32(0)) // desc len
	_ = binary.Write(&pic, binary.BigEndian, [4]uint32{640, 640, 32, 0})
	_ = binary.Write(&pic, binary.BigEndian, uint32(len(coverPNG)))
	pic.Write(coverPNG)
	picBytes := pic.Bytes()
	flac.Write([]byte{0x80 | 0x06, byte(len(picBytes) >> 16), byte(len(picBytes) >> 8), byte(len(picBytes))})
	flac.Write(picBytes)

	raw := flac.Bytes()
	reader := bytes.NewReader(raw)
	info := Inspect(reader, int64(len(raw)), "lawrence.flac")
	if info == nil {
		t.Fatalf("expected FLAC metadata to be extracted")
	}
	if cur, _ := reader.Seek(0, io.SeekCurrent); cur != 0 {
		t.Fatalf("expected Inspect to rewind reader to 0, got %d", cur)
	}
	if math.Abs(info.Duration-215.0) > 0.05 {
		t.Fatalf("expected duration=215.0s, got %v", info.Duration)
	}
	if info.Title != "Merry Christmas Mr. Lawrence" || info.Artist != "坂本龍一" || info.Album != "1996" || info.Year != 1996 {
		t.Fatalf("unexpected tags: %+v", info)
	}
	if !info.HasThumb || len(info.CoverJPEG) == 0 || info.ThumbHash == "" {
		t.Fatalf("expected downscaled CoverJPEG and ThumbHash, got hasThumb=%v len=%d hash=%q", info.HasThumb, len(info.CoverJPEG), info.ThumbHash)
	}
}

func TestInspectMP3WithUTF16ID3v23APICAndXingVBR(t *testing.T) {
	coverPNG := sampleCoverPNG(t, 500, 500)

	encodeUTF16Frame := func(id string, text string) []byte {
		var payload bytes.Buffer
		payload.WriteByte(1) // UTF-16 with BOM
		payload.Write([]byte{0xFF, 0xFE})
		for _, u := range utf16.Encode([]rune(text)) {
			_ = binary.Write(&payload, binary.LittleEndian, u)
		}
		var fr bytes.Buffer
		fr.WriteString(id)
		_ = binary.Write(&fr, binary.BigEndian, uint32(payload.Len()))
		fr.Write([]byte{0, 0})
		fr.Write(payload.Bytes())
		return fr.Bytes()
	}

	var tagBody bytes.Buffer
	tagBody.Write(encodeUTF16Frame("TIT2", "夜曲"))
	tagBody.Write(encodeUTF16Frame("TPE1", "周杰伦"))
	tagBody.Write(encodeUTF16Frame("TALB", "十一月的萧邦"))
	tagBody.Write(encodeUTF16Frame("TYER", "2005"))

	// APIC frame
	var apic bytes.Buffer
	apic.WriteByte(0) // ISO-8859-1 desc
	apic.WriteString("image/png\x00")
	apic.WriteByte(3) // Front Cover
	apic.WriteByte(0) // empty desc
	apic.Write(coverPNG)
	tagBody.WriteString("APIC")
	_ = binary.Write(&tagBody, binary.BigEndian, uint32(apic.Len()))
	tagBody.Write([]byte{0, 0})
	tagBody.Write(apic.Bytes())

	// Build ID3v2.3 header with synchsafe length
	tb := tagBody.Bytes()
	tl := len(tb)
	var mp3 bytes.Buffer
	mp3.WriteString("ID3")
	mp3.Write([]byte{3, 0, 0})
	mp3.Write([]byte{
		byte((tl >> 21) & 0x7F),
		byte((tl >> 14) & 0x7F),
		byte((tl >> 7) & 0x7F),
		byte(tl & 0x7F),
	})
	mp3.Write(tb)

	// Append MPEG1 Layer III 44100Hz 128kbps frame (417 bytes) containing Xing VBR frame count (8600 frames -> ~224.65s)
	frame := make([]byte, 417)
	frame[0] = 0xFF
	frame[1] = 0xFB // MPEG1 Layer III
	frame[2] = 0x90 // 128 kbps, 44100 Hz
	frame[3] = 0x00
	copy(frame[36:], []byte("Xing"))
	binary.BigEndian.PutUint32(frame[40:44], 0x01) // Frames flag
	binary.BigEndian.PutUint32(frame[44:48], 8600)
	mp3.Write(frame)

	raw := mp3.Bytes()
	info := Inspect(bytes.NewReader(raw), int64(len(raw)), "nocturne.mp3")
	if info == nil {
		t.Fatalf("expected MP3 metadata to be extracted")
	}
	if info.Title != "夜曲" || info.Artist != "周杰伦" || info.Album != "十一月的萧邦" || info.Year != 2005 {
		t.Fatalf("unexpected MP3 tags: %+v", info)
	}
	if math.Abs(info.Duration-224.65) > 0.2 {
		t.Fatalf("expected Xing duration ~224.65s, got %v", info.Duration)
	}
	if !info.HasThumb || len(info.CoverJPEG) == 0 || info.ThumbHash == "" {
		t.Fatalf("expected MP3 APIC cover & ThumbHash")
	}
}

func makeBox(boxType string, payload []byte) []byte {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.BigEndian, uint32(8+len(payload)))
	b.WriteString(boxType)
	b.Write(payload)
	return b.Bytes()
}

func TestInspectMP4WithMoovAtEndOfFileAndItunesAtoms(t *testing.T) {
	coverPNG := sampleCoverPNG(t, 400, 400)

	// ftyp
	ftyp := makeBox("ftyp", []byte("isom\x00\x00\x02\x00isomiso2avc1mp41"))
	// Simulated large mdat BEFORE moov (non-faststart layout)
	mdat := makeBox("mdat", make([]byte, 256*1024))

	// mvhd v0: timescale=1000, duration=184500 (184.5s)
	mvhdPayload := make([]byte, 100)
	binary.BigEndian.PutUint32(mvhdPayload[12:16], 1000)
	binary.BigEndian.PutUint32(mvhdPayload[16:20], 184500)
	mvhd := makeBox("mvhd", mvhdPayload)

	// tkhd v0: 1920 x 1080 (fixed point 16.16 at offset 76..84), identity matrix
	tkhdPayload := make([]byte, 84)
	binary.BigEndian.PutUint32(tkhdPayload[40:44], 0x00010000)
	binary.BigEndian.PutUint32(tkhdPayload[56:60], 0x00010000)
	binary.BigEndian.PutUint32(tkhdPayload[76:80], 1920<<16)
	binary.BigEndian.PutUint32(tkhdPayload[80:84], 1080<<16)
	tkhd := makeBox("tkhd", tkhdPayload)

	hdlrPayload := make([]byte, 24)
	copy(hdlrPayload[8:12], []byte("vide"))
	hdlr := makeBox("hdlr", hdlrPayload)

	stsdPayload := make([]byte, 48)
	binary.BigEndian.PutUint32(stsdPayload[4:8], 1)
	binary.BigEndian.PutUint32(stsdPayload[8:12], 32)
	copy(stsdPayload[12:16], []byte("hvc1"))
	stbl := makeBox("stbl", makeBox("stsd", stsdPayload))
	mdia := makeBox("mdia", append(hdlr, makeBox("minf", stbl)...))
	trak := makeBox("trak", append(tkhd, mdia...))

	// udta -> meta -> ilst (©nam, ©ART, ©alb, covr, plus ©xyz GPS that MUST NOT leak)
	mkIlstItem := func(fourcc string, dataType uint32, raw []byte) []byte {
		var dp bytes.Buffer
		_ = binary.Write(&dp, binary.BigEndian, dataType)
		_ = binary.Write(&dp, binary.BigEndian, uint32(0))
		dp.Write(raw)
		return makeBox(fourcc, makeBox("data", dp.Bytes()))
	}
	var ilstPayload bytes.Buffer
	ilstPayload.Write(mkIlstItem("\xa9nam", 1, []byte(" Alpine Footage ")))
	ilstPayload.Write(mkIlstItem("\xa9ART", 1, []byte("Studio Archive")))
	ilstPayload.Write(mkIlstItem("\xa9alb", 1, []byte("4K Reels")))
	ilstPayload.Write(mkIlstItem("\xa9xyz", 1, []byte("+35.6895+139.6917/")))
	ilstPayload.Write(mkIlstItem("covr", 14, coverPNG))

	metaPayload := append([]byte{0, 0, 0, 0}, makeBox("ilst", ilstPayload.Bytes())...)
	udta := makeBox("udta", makeBox("meta", metaPayload))

	moov := makeBox("moov", bytes.Join([][]byte{mvhd, trak, udta}, nil))
	fullFile := bytes.Join([][]byte{ftyp, mdat, moov}, nil)

	info := Inspect(bytes.NewReader(fullFile), int64(len(fullFile)), "camera-clip.mp4")
	if info == nil {
		t.Fatalf("expected MP4 metadata to be extracted from tail moov")
	}
	if math.Abs(info.Duration-184.5) > 0.05 || info.Width != 1920 || info.Height != 1080 || info.Codec != "HEVC" {
		t.Fatalf("unexpected MP4 technical specs: %+v", info)
	}
	if info.Title != "Alpine Footage" || info.Artist != "Studio Archive" || info.Album != "4K Reels" {
		t.Fatalf("unexpected MP4 ilst tags: %+v", info)
	}
	if !info.HasThumb || len(info.CoverJPEG) == 0 || info.ThumbHash == "" {
		t.Fatalf("expected MP4 covr art and ThumbHash")
	}
}
