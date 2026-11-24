package engine

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	btProtocolString = "BitTorrent protocol"
	btBlockSize      = 16 * 1024

	msgChoke         byte = 0
	msgUnchoke       byte = 1
	msgInterested    byte = 2
	msgNotInterested byte = 3
	msgHave          byte = 4
	msgBitfield      byte = 5
	msgRequest       byte = 6
	msgPiece         byte = 7
	msgCancel        byte = 8
)

// GeneratePeerID returns a BEP 20 peer ID ("-EX0010-" + 12 random bytes).
func GeneratePeerID() [20]byte {
	var id [20]byte
	copy(id[:8], "-EX0010-")
	_, _ = rand.Read(id[8:])
	return id
}

func buildHandshake(infoHash, peerID [20]byte) [68]byte {
	var h [68]byte
	h[0] = byte(len(btProtocolString))
	copy(h[1:20], btProtocolString)
	copy(h[28:48], infoHash[:])
	copy(h[48:68], peerID[:])
	return h
}

func readHandshake(r io.Reader) (infoHash, peerID [20]byte, err error) {
	var h [68]byte
	if _, err = io.ReadFull(r, h[:]); err != nil {
		return
	}
	if int(h[0]) != len(btProtocolString) || string(h[1:20]) != btProtocolString {
		err = errors.New("bt: invalid protocol handshake")
		return
	}
	copy(infoHash[:], h[28:48])
	copy(peerID[:], h[48:68])
	return
}

func writeBTMessage(w io.Writer, msgID byte, payload []byte) error {
	var hdr [5]byte
	binary.BigEndian.PutUint32(hdr[0:4], uint32(1+len(payload)))
	hdr[4] = msgID
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		_, err := w.Write(payload)
		return err
	}
	return nil
}

func readBTMessage(r io.Reader) (msgID byte, payload []byte, keepAlive bool, err error) {
	var lenBuf [4]byte
	if _, err = io.ReadFull(r, lenBuf[:]); err != nil {
		return
	}
	length := binary.BigEndian.Uint32(lenBuf[:])
	if length == 0 {
		return 0, nil, true, nil
	}
	if length > 2*1024*1024 {
		return 0, nil, false, fmt.Errorf("bt: message too large (%d)", length)
	}
	buf := make([]byte, length)
	if _, err = io.ReadFull(r, buf); err != nil {
		return
	}
	return buf[0], buf[1:], false, nil
}

// PeerSeeder serves a complete torrent payload over the BEP 3 TCP peer wire protocol.
// Used both for post-download seeding (with upload bandwidth cap & ratio tracking) and E2E tests.
type PeerSeeder struct {
	meta      *TorrentMeta
	data      []byte
	peerID    [20]byte
	listener  net.Listener
	upLimiter *TokenBucket
	uploaded  atomic.Int64
	wg        sync.WaitGroup
	stopOnce  sync.Once
	done      chan struct{}
}

// StartPeerSeeder binds a TCP listener (use "127.0.0.1:0" for loopback tests) and seeds meta/data.
func StartPeerSeeder(listenAddr string, meta *TorrentMeta, data []byte, maxUpBps int64) (*PeerSeeder, error) {
	if int64(len(data)) != meta.TotalLength {
		return nil, fmt.Errorf("seeder data size %d != torrent length %d", len(data), meta.TotalLength)
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, err
	}
	s := &PeerSeeder{
		meta:      meta,
		data:      data,
		peerID:    GeneratePeerID(),
		listener:  ln,
		upLimiter: NewTokenBucket(maxUpBps),
		done:      make(chan struct{}),
	}
	s.wg.Add(1)
	go s.acceptLoop()
	return s, nil
}

// Addr returns the listening TCP address.
func (s *PeerSeeder) Addr() *net.TCPAddr {
	return s.listener.Addr().(*net.TCPAddr)
}

// PeerID returns the seeder's 20-byte peer ID.
func (s *PeerSeeder) PeerID() [20]byte { return s.peerID }

// UploadedBytes returns total piece payload bytes uploaded to peers.
func (s *PeerSeeder) UploadedBytes() int64 { return s.uploaded.Load() }

// Close stops accepting connections and waits for active handlers to finish.
func (s *PeerSeeder) Close() error {
	var closeErr error
	s.stopOnce.Do(func() {
		close(s.done)
		closeErr = s.listener.Close()
		s.wg.Wait()
	})
	return closeErr
}

func (s *PeerSeeder) acceptLoop() {
	defer s.wg.Done()
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			select {
			case <-s.done:
				return
			default:
				continue
			}
		}
		s.wg.Add(1)
		go func(c net.Conn) {
			defer s.wg.Done()
			s.serveConn(c)
		}(conn)
	}
}

func (s *PeerSeeder) serveConn(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))

	ih, _, err := readHandshake(conn)
	if err != nil || ih != s.meta.InfoHash {
		return
	}
	hs := buildHandshake(s.meta.InfoHash, s.peerID)
	if _, err := conn.Write(hs[:]); err != nil {
		return
	}

	// Send full bitfield (all pieces available) + unchoke.
	bfLen := (len(s.meta.Pieces) + 7) / 8
	bf := make([]byte, bfLen)
	for i := 0; i < len(s.meta.Pieces); i++ {
		bf[i/8] |= 1 << (7 - uint(i%8))
	}
	if err := writeBTMessage(conn, msgBitfield, bf); err != nil {
		return
	}
	if err := writeBTMessage(conn, msgUnchoke, nil); err != nil {
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-s.done:
			cancel()
			_ = conn.Close()
		case <-ctx.Done():
		}
	}()

	for {
		_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
		id, payload, ka, err := readBTMessage(conn)
		if err != nil {
			return
		}
		if ka {
			continue
		}
		switch id {
		case msgInterested:
			_ = writeBTMessage(conn, msgUnchoke, nil)
		case msgRequest:
			if len(payload) != 12 {
				return
			}
			idx := int(binary.BigEndian.Uint32(payload[0:4]))
			begin := int64(binary.BigEndian.Uint32(payload[4:8]))
			length := int64(binary.BigEndian.Uint32(payload[8:12]))
			if idx < 0 || idx >= len(s.meta.Pieces) || length <= 0 || length > 128*1024 {
				return
			}
			pieceLen := s.meta.PieceLengthFor(idx)
			if begin < 0 || begin+length > pieceLen {
				return
			}
			absStart := int64(idx)*s.meta.PieceLength + begin
			block := s.data[absStart : absStart+length]
			if err := s.upLimiter.Wait(ctx, len(block)); err != nil {
				return
			}
			resp := make([]byte, 8+len(block))
			binary.BigEndian.PutUint32(resp[0:4], uint32(idx))
			binary.BigEndian.PutUint32(resp[4:8], uint32(begin))
			copy(resp[8:], block)
			if err := writeBTMessage(conn, msgPiece, resp); err != nil {
				return
			}
			s.uploaded.Add(int64(len(block)))
		}
	}
}

// DownloadTorrentFromPeer downloads and SHA-1-verifies all pieces of meta from a single BEP 3 peer.
func DownloadTorrentFromPeer(
	ctx context.Context,
	peer PeerAddr,
	meta *TorrentMeta,
	peerID [20]byte,
	limiter *TokenBucket,
	onPiece func(downloadedBytes int64),
) ([]byte, error) {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", peer.String())
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	go func() {
		<-ctx.Done()
		_ = conn.Close()
	}()

	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	hs := buildHandshake(meta.InfoHash, peerID)
	if _, err := conn.Write(hs[:]); err != nil {
		return nil, err
	}
	remoteIH, _, err := readHandshake(conn)
	if err != nil {
		return nil, err
	}
	if remoteIH != meta.InfoHash {
		return nil, errors.New("bt: peer returned mismatched infohash")
	}

	if err := writeBTMessage(conn, msgInterested, nil); err != nil {
		return nil, err
	}

	// Wait for unchoke (consuming bitfield/have along the way)
	unchoked := false
	for !unchoked {
		id, _, ka, err := readBTMessage(conn)
		if err != nil {
			return nil, err
		}
		if ka {
			continue
		}
		if id == msgUnchoke {
			unchoked = true
		}
	}

	full := make([]byte, meta.TotalLength)
	var downloaded int64

	for pieceIdx := 0; pieceIdx < len(meta.Pieces); pieceIdx++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pLen := meta.PieceLengthFor(pieceIdx)
		pieceBuf := make([]byte, pLen)

		for begin := int64(0); begin < pLen; begin += btBlockSize {
			reqLen := int64(btBlockSize)
			if begin+reqLen > pLen {
				reqLen = pLen - begin
			}
			var reqPayload [12]byte
			binary.BigEndian.PutUint32(reqPayload[0:4], uint32(pieceIdx))
			binary.BigEndian.PutUint32(reqPayload[4:8], uint32(begin))
			binary.BigEndian.PutUint32(reqPayload[8:12], uint32(reqLen))
			if err := writeBTMessage(conn, msgRequest, reqPayload[:]); err != nil {
				return nil, err
			}

			for {
				_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
				id, payload, ka, err := readBTMessage(conn)
				if err != nil {
					return nil, err
				}
				if ka {
					continue
				}
				if id == msgChoke {
					return nil, errors.New("bt: peer choked during transfer")
				}
				if id != msgPiece {
					continue
				}
				if len(payload) < 8 {
					return nil, errors.New("bt: short piece message")
				}
				gotIdx := int(binary.BigEndian.Uint32(payload[0:4]))
				gotBegin := int64(binary.BigEndian.Uint32(payload[4:8]))
				block := payload[8:]
				if gotIdx != pieceIdx || gotBegin != begin || int64(len(block)) != reqLen {
					return nil, fmt.Errorf("bt: unexpected block idx=%d begin=%d len=%d", gotIdx, gotBegin, len(block))
				}
				if err := limiter.Wait(ctx, len(block)); err != nil {
					return nil, err
				}
				copy(pieceBuf[begin:begin+reqLen], block)
				downloaded += reqLen
				break
			}
		}

		// Verify piece SHA-1 against metainfo
		sum := sha1.Sum(pieceBuf)
		if !bytes.Equal(sum[:], meta.Pieces[pieceIdx][:]) {
			return nil, fmt.Errorf("bt: SHA-1 mismatch on piece %d", pieceIdx)
		}
		absOff := int64(pieceIdx) * meta.PieceLength
		copy(full[absOff:absOff+pLen], pieceBuf)
		if onPiece != nil {
			onPiece(downloaded)
		}
	}

	return full, nil
}

// DownloadTorrentFromWebSeed fetches pieces via BEP 19 HTTP WebSeed and verifies every SHA-1 piece hash.
func DownloadTorrentFromWebSeed(
	ctx context.Context,
	client *http.Client,
	webSeedURL string,
	meta *TorrentMeta,
	limiter *TokenBucket,
	onPiece func(downloadedBytes int64),
) ([]byte, error) {
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, webSeedURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("webseed HTTP %d", resp.StatusCode)
	}

	full := make([]byte, meta.TotalLength)
	var downloaded int64
	for pieceIdx := 0; pieceIdx < len(meta.Pieces); pieceIdx++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pLen := meta.PieceLengthFor(pieceIdx)
		pieceBuf := make([]byte, pLen)
		if _, err := io.ReadFull(resp.Body, pieceBuf); err != nil {
			return nil, fmt.Errorf("webseed read piece %d: %w", pieceIdx, err)
		}
		if err := limiter.Wait(ctx, len(pieceBuf)); err != nil {
			return nil, err
		}
		sum := sha1.Sum(pieceBuf)
		if !bytes.Equal(sum[:], meta.Pieces[pieceIdx][:]) {
			return nil, fmt.Errorf("webseed SHA-1 mismatch on piece %d", pieceIdx)
		}
		absOff := int64(pieceIdx) * meta.PieceLength
		copy(full[absOff:absOff+pLen], pieceBuf)
		downloaded += pLen
		if onPiece != nil {
			onPiece(downloaded)
		}
	}
	return full, nil
}
