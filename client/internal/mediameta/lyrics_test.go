package mediameta

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestExtractLyricsFLACAndID3AndMP4(t *testing.T) {
	// 1. FLAC VORBIS_COMMENT with LYRICS
	vendor := []byte("tcd")
	comment := []byte("LYRICS=[00:02.00]晴天\n[00:05.50]故事的小黄花")
	vcBuf := new(bytes.Buffer)
	_ = binary.Write(vcBuf, binary.LittleEndian, uint32(len(vendor)))
	vcBuf.Write(vendor)
	_ = binary.Write(vcBuf, binary.LittleEndian, uint32(1))
	_ = binary.Write(vcBuf, binary.LittleEndian, uint32(len(comment)))
	vcBuf.Write(comment)

	flacBuf := new(bytes.Buffer)
	flacBuf.WriteString("fLaC")
	bLen := vcBuf.Len()
	flacBuf.Write([]byte{0x84, byte(bLen >> 16), byte(bLen >> 8), byte(bLen)})
	flacBuf.Write(vcBuf.Bytes())

	flacBytes := flacBuf.Bytes()
	got, ok := ExtractLyrics(bytes.NewReader(flacBytes), int64(len(flacBytes)), "sunny.flac")
	if !ok {
		t.Fatalf("expected FLAC lyrics to be extracted")
	}
	if string(got) != "[00:02.00]晴天\n[00:05.50]故事的小黄花" {
		t.Fatalf("unexpected FLAC lyrics: %q", string(got))
	}

	// 2. MP3 ID3v2.3 USLT with legacy GBK bytes in enc=0 (preserved losslessly)
	gbkRaw := append([]byte("[00:01.00]"), 0xc6, 0xdf, 0xc0, 0xef, 0xcf, 0xe3) // "七里香" in GBK
	usltPayload := append([]byte{0x00, 'c', 'h', 'i', 0x00}, gbkRaw...)
	mp3Buf := new(bytes.Buffer)
	fLen := len(usltPayload)
	totalTagLen := 10 + fLen
	mp3Buf.WriteString("ID3")
	mp3Buf.Write([]byte{0x03, 0x00, 0x00})
	mp3Buf.Write([]byte{
		byte((totalTagLen >> 21) & 0x7f),
		byte((totalTagLen >> 14) & 0x7f),
		byte((totalTagLen >> 7) & 0x7f),
		byte(totalTagLen & 0x7f),
	})
	mp3Buf.WriteString("USLT")
	_ = binary.Write(mp3Buf, binary.BigEndian, uint32(fLen))
	mp3Buf.Write([]byte{0x00, 0x00})
	mp3Buf.Write(usltPayload)
	mp3Buf.Write(make([]byte, 32))

	mp3Bytes := mp3Buf.Bytes()
	gotMP3, ok := ExtractLyrics(bytes.NewReader(mp3Bytes), int64(len(mp3Bytes)), "qilixiang.mp3")
	if !ok || !bytes.Equal(gotMP3, gbkRaw) {
		t.Fatalf("expected lossless raw GBK USLT bytes, got ok=%v bytes=%x", ok, gotMP3)
	}

	// 3. M4A with mdat before moov -> udta -> meta -> ilst -> ©lyr -> data
	makeBox := func(bType string, payload []byte) []byte {
		b := new(bytes.Buffer)
		_ = binary.Write(b, binary.BigEndian, uint32(8+len(payload)))
		b.WriteString(bType)
		b.Write(payload)
		return b.Bytes()
	}
	lyrText := []byte("[00:08.00]M4A tail moov lyrics")
	dataPayload := append(make([]byte, 8), lyrText...)
	dataBox := makeBox("data", dataPayload)
	lyrBox := makeBox("\xa9lyr", dataBox)
	ilstBox := makeBox("ilst", lyrBox)
	metaBox := makeBox("meta", append(make([]byte, 4), ilstBox...))
	udtaBox := makeBox("udta", metaBox)
	moovBox := makeBox("moov", udtaBox)

	m4aBytes := append(
		makeBox("ftyp", []byte("M4A \x00\x00\x00\x00")),
		append(makeBox("mdat", make([]byte, 2048)), moovBox...)...,
	)
	gotM4A, ok := ExtractLyrics(bytes.NewReader(m4aBytes), int64(len(m4aBytes)), "song.m4a")
	if !ok || string(gotM4A) != string(lyrText) {
		t.Fatalf("expected M4A tail moov lyrics %q, got ok=%v %q", string(lyrText), ok, string(gotM4A))
	}
}
