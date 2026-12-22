package tunnel

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	yamux "github.com/libp2p/go-yamux/v5"
)

const (
	upgrade  = "lexora-relay-v2"
	accepted = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + upgrade + "\r\n\r\n"
)

func (h *Hub) authorize(req *http.Request) (lease, int) {
	token, ok := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if req.Method != "GET" || req.RequestURI != "/v2/tunnel" || req.Proto != "HTTP/1.1" || req.ContentLength != 0 ||
		!ok || len(req.Header.Values("Authorization")) != 1 || !tokenPattern.MatchString(token) ||
		len(req.Header.Values("Origin")) != 0 || len(req.Header.Values("X-Lexora-Request")) != 0 ||
		len(req.Header.Values("Upgrade")) != 1 || !strings.EqualFold(req.Header.Get("Upgrade"), upgrade) ||
		len(req.Header.Values("Connection")) != 1 || !strings.EqualFold(req.Header.Get("Connection"), "Upgrade") {
		return lease{}, http.StatusBadRequest
	}
	h.mu.Lock()
	available := h.availableLocked()
	generation := h.policy.DisconnectGeneration
	h.mu.Unlock()
	if !available {
		return lease{}, http.StatusServiceUnavailable
	}
	select {
	case h.auth <- struct{}{}:
		defer func() { <-h.auth }()
	default:
		return lease{}, http.StatusServiceUnavailable
	}
	started := time.Now()
	l, err := h.cloud.consume(req.Context(), token)
	h.metrics.consume.observe(time.Since(started))
	l.generation = generation
	if err == errDenied {
		return lease{}, http.StatusUnauthorized
	}
	if err != nil {
		return lease{}, http.StatusServiceUnavailable
	}
	return l, 0
}

// Upgrade and the first multiplexed frames can arrive in the same packet.
type wire struct {
	net.Conn
	reader    *bufio.Reader
	remaining uint64
	resetID   uint32
	onSYN     func(uint32)
	onReset   func(uint32)
}

// Yamux v5 has no stream reset notification. A reset after FIN is invisible to
// Read, and a rate-limited pipe may not be reading at all. Observe only the
// outer frame headers and notify after Yamux has consumed the reset.
func (w *wire) Read(buf []byte) (int, error) {
	const headerSize, data, windowUpdate, syn, rst = 12, 0, 1, 1, 8
	if w.remaining == 0 {
		if w.resetID != 0 {
			w.onReset(w.resetID)
			w.resetID = 0
		}
		header, err := w.reader.Peek(headerSize)
		if err != nil {
			return 0, err
		}
		w.remaining = headerSize
		if header[1] == data {
			w.remaining += uint64(binary.BigEndian.Uint32(header[8:]))
		}
		if header[1] <= windowUpdate {
			id := binary.BigEndian.Uint32(header[4:])
			if header[3]&syn != 0 && w.onSYN != nil {
				w.onSYN(id)
			}
			if header[3]&rst != 0 {
				w.resetID = id
			}
		}
	}
	n, err := w.reader.Read(buf[:min(uint64(len(buf)), w.remaining)])
	w.remaining -= uint64(n)
	return n, err
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method == http.MethodGet && req.RequestURI == "/healthz" {
		h.health(w, req)
		return
	}
	l, status := h.authorize(req)
	if status != 0 {
		h.metrics.reject(status)
		w.WriteHeader(status)
		return
	}
	conn, rw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		h.metrics.reject(http.StatusInternalServerError)
		return
	}
	defer conn.Close()
	link, status := h.register(l, conn)
	if status != 0 {
		h.metrics.reject(status)
		conn.SetWriteDeadline(time.Now().Add(time.Second))
		fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", status, http.StatusText(status))
		return
	}
	defer h.drop(link, linkClosed)
	expiry := time.AfterFunc(time.Until(l.ExpiresAt), func() { h.drop(link, leaseExpired) })
	defer expiry.Stop()
	conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if _, err := io.WriteString(conn, accepted); err != nil {
		return
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return
	}
	raw := &wire{Conn: conn, reader: rw.Reader, onReset: func(id uint32) {
		h.resetStream(link, id)
	}}
	if l.Role == "client" {
		raw.onSYN = func(id uint32) {
			h.mu.Lock()
			// At most the accept backlog and the one stream being admitted.
			if len(link.pending) < sessionTunnels+1 {
				link.pending[id] = false
			}
			h.mu.Unlock()
		}
	}
	mux, err := h.multiplex(raw, l.Role == "host")
	if err != nil {
		return
	}
	defer mux.Close()
	h.mu.Lock()
	link.mux = mux
	h.mu.Unlock()
	if l.Role == "host" {
		<-mux.CloseChan()
		return
	}
	for {
		front, err := mux.AcceptStream()
		if err != nil {
			return
		}
		h.openStream(link, front)
	}
}

func (h *Hub) multiplex(conn net.Conn, host bool) (*yamux.Session, error) {
	config := yamux.DefaultConfig()
	config.LogOutput = io.Discard
	config.KeepAliveInterval = 10 * time.Second
	config.MeasureRTTInterval = config.KeepAliveInterval
	config.AcceptBacklog = sessionTunnels
	config.MaxMessageSize = 32 << 10
	config.MaxStreamWindowSize = 1 << 20
	config.ReadBufSize = 0
	if host {
		// Only the relay may open a stream towards a desktop.
		config.MaxIncomingStreams = 0
		return yamux.Client(conn, config, nil)
	}
	config.MaxIncomingStreams = sessionTunnels
	return yamux.Server(conn, config, h.newWindow)
}
