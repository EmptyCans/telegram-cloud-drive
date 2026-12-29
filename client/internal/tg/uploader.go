package tg

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/gotd/td/bin"
	"github.com/gotd/td/telegram/uploader"
	"github.com/gotd/td/tg"

	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
)

type retryingPartInvoker struct {
	base tg.Invoker
}

func (r retryingPartInvoker) Invoke(ctx context.Context, input bin.Encoder, output bin.Decoder) error {
	diagOn := diag.Enabled()
	var t0 time.Time
	if diagOn {
		t0 = time.Now()
		diag.Global().InflightUL.Add(1)
		defer diag.Global().InflightUL.Add(-1)
	}
	err := withRPCRetry(ctx, func() error {
		return r.base.Invoke(ctx, input, output)
	})
	if diagOn && err == nil {
		diag.RecordUploadSampleRTT(time.Since(t0))
	}
	return err
}

const MaxSingleFileSize = 2000 * 1024 * 1024 // ~2 GiB Telegram Bot MTProto limit

type UploadResult struct {
	ChatID    int64
	MessageID int
	Size      int64
	Mime      string
	SHA256    string
}

type UploadOptions struct {
	ThumbJPEG []byte
}

type RichMediaUploader interface {
	UploadStreamWithOptions(
		ctx context.Context,
		chatID int64,
		name string,
		mimeType string,
		r io.Reader,
		size int64,
		opts UploadOptions,
		onProgress func(uploaded, total int64),
	) (*UploadResult, error)
}

type uploadProgressAdapter struct {
	total    int64
	cb       func(uploaded, total int64)
	lastSent *atomic.Int64
}

func (p uploadProgressAdapter) Chunk(_ context.Context, state uploader.ProgressState) error {
	if p.lastSent != nil {
		for {
			prev := p.lastSent.Load()
			if state.Uploaded <= prev {
				break
			}
			if p.lastSent.CompareAndSwap(prev, state.Uploaded) {
				diag.AddUploadBytes(state.Uploaded - prev)
				break
			}
		}
	}
	if p.cb != nil {
		total := state.Total
		if total <= 0 {
			total = p.total
		}
		p.cb(state.Uploaded, total)
	}
	return nil
}

func (e *Engine) UploadStream(
	ctx context.Context,
	chatID int64,
	name string,
	mimeType string,
	r io.Reader,
	size int64,
	onProgress func(uploaded, total int64),
) (*UploadResult, error) {
	return e.UploadStreamWithOptions(ctx, chatID, name, mimeType, r, size, UploadOptions{}, onProgress)
}

func (e *Engine) UploadStreamWithOptions(
	ctx context.Context,
	chatID int64,
	name string,
	mimeType string,
	r io.Reader,
	size int64,
	opts UploadOptions,
	onProgress func(uploaded, total int64),
) (*UploadResult, error) {
	if size < 0 {
		return nil, fmt.Errorf("invalid file size: %d", size)
	}
	if size > MaxSingleFileSize {
		return nil, fmt.Errorf("单文件大小 %d 字节超过 Bot MTProto 2 GB 上限", size)
	}
	if mimeType == "" {
		mimeType = mime.TypeByExtension(filepath.Ext(name))
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
	}
	if size == 0 {
		sum := sha256.Sum256(nil)
		return &UploadResult{
			ChatID: chatID,
			Size:   0,
			Mime:   mimeType,
			SHA256: hex.EncodeToString(sum[:]),
		}, nil
	}

	ch, err := e.ResolveChannel(ctx, chatID)
	if err != nil {
		return nil, err
	}

	hasher := sha256.New()
	tee := io.TeeReader(r, hasher)

	diag.Global().ActiveUploads.Add(1)
	defer diag.Global().ActiveUploads.Add(-1)

	partClient := tg.NewClient(retryingPartInvoker{base: e.client})
	up := uploader.NewUploader(partClient).
		WithPartSize(uploader.MaximumPartSize).
		WithThreads(e.cfg.Telegram.UploadThreads).
		WithProgress(uploadProgressAdapter{total: size, cb: onProgress, lastSent: &atomic.Int64{}})

	inputFile, err := up.Upload(ctx, uploader.NewUpload(name, tee, size))
	if err != nil {
		return nil, fmt.Errorf("mtproto upload parts failed: %w", err)
	}

	var thumbInput tg.InputFileClass
	if len(opts.ThumbJPEG) > 0 && len(opts.ThumbJPEG) <= 256*1024 {
		thumbUp := uploader.NewUploader(partClient).WithThreads(1)
		if uploadedThumb, terr := thumbUp.Upload(ctx, uploader.NewUpload("thumb.jpg", bytes.NewReader(opts.ThumbJPEG), int64(len(opts.ThumbJPEG)))); terr == nil {
			thumbInput = uploadedThumb
		}
	}

	mediaDoc := &tg.InputMediaUploadedDocument{
		File:      inputFile,
		MimeType:  mimeType,
		ForceFile: true,
		Attributes: []tg.DocumentAttributeClass{
			&tg.DocumentAttributeFilename{FileName: name},
		},
	}
	if thumbInput != nil {
		mediaDoc.SetThumb(thumbInput)
	}

	// Keep RandomID fixed across retries so Telegram deduplicates retried sendMedia RPCs.
	randomID := cryptoRandomInt64()
	var updates tg.UpdatesClass
	err = withRPCRetry(ctx, func() error {
		var sendErr error
		updates, sendErr = e.API().MessagesSendMedia(ctx, &tg.MessagesSendMediaRequest{
			Peer: &tg.InputPeerChannel{
				ChannelID:  ch.ChannelID,
				AccessHash: ch.AccessHash,
			},
			Media:    mediaDoc,
			RandomID: randomID,
		})
		return sendErr
	})
	if err != nil {
		return nil, fmt.Errorf("mtproto send media failed: %w", err)
	}

	msgID, ok := extractSentMessageID(updates)
	if !ok || msgID <= 0 {
		return nil, fmt.Errorf("无法从 Telegram 返回结果中解析 message_id")
	}

	return &UploadResult{
		ChatID:    chatID,
		MessageID: msgID,
		Size:      size,
		Mime:      mimeType,
		SHA256:    hex.EncodeToString(hasher.Sum(nil)),
	}, nil
}

func extractSentMessageID(updates tg.UpdatesClass) (int, bool) {
	switch u := updates.(type) {
	case *tg.UpdateShortSentMessage:
		return u.ID, true
	case *tg.UpdateShort:
		return extractFromUpdate(u.Update)
	case *tg.Updates:
		for _, upd := range u.Updates {
			if id, ok := extractFromUpdate(upd); ok {
				return id, true
			}
		}
	case *tg.UpdatesCombined:
		for _, upd := range u.Updates {
			if id, ok := extractFromUpdate(upd); ok {
				return id, true
			}
		}
	}
	return 0, false
}

func extractFromUpdate(upd tg.UpdateClass) (int, bool) {
	switch m := upd.(type) {
	case *tg.UpdateMessageID:
		return m.ID, true
	case *tg.UpdateNewChannelMessage:
		if msg, ok := m.Message.(*tg.Message); ok {
			return msg.ID, true
		}
	case *tg.UpdateNewMessage:
		if msg, ok := m.Message.(*tg.Message); ok {
			return msg.ID, true
		}
	}
	return 0, false
}

func cryptoRandomInt64() int64 {
	var b [8]byte
	_, _ = rand.Read(b[:])
	v := int64(binary.LittleEndian.Uint64(b[:]) & 0x7fffffffffffffff)
	if v == 0 {
		return 1
	}
	return v
}
