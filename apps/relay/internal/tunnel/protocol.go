package tunnel

import (
	"bufio"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const (
	upgrade    = "lexora-relay-v1"
	accepted   = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + upgrade + "\r\n\r\n"
	workHeader = "X-Lexora-Request"
)

type peer struct {
	net.Conn
	lease
	reader *bufio.Reader
}

func (h *Hub) authorize(req *http.Request, id string) (lease, int) {
	token, ok := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if req.Method != "GET" || req.RequestURI != "/v1/tunnel" || req.Proto != "HTTP/1.1" || req.ContentLength != 0 ||
		!ok || len(req.Header.Values("Authorization")) != 1 || !tokenPattern.MatchString(token) || len(req.Header.Values("Origin")) != 0 ||
		!strings.EqualFold(req.Header.Get("Upgrade"), upgrade) || !strings.EqualFold(req.Header.Get("Connection"), "Upgrade") {
		return lease{}, http.StatusBadRequest
	}
	slots := h.auth
	if len(req.Header.Values(workHeader)) > 0 {
		if _, err := hex.DecodeString(id); err != nil || len(id) != 32 || len(req.Header.Values(workHeader)) != 1 {
			return lease{}, http.StatusBadRequest
		}
		slots = h.workAuth
	}
	h.mu.Lock()
	available := h.availableLocked() && (id == "" || h.policy.State == "online")
	generation := h.policy.DisconnectGeneration
	requested := id == "" || h.pending[id] != nil
	h.mu.Unlock()
	if !available {
		return lease{}, http.StatusServiceUnavailable
	}
	if !requested {
		return lease{}, http.StatusUnauthorized
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		return lease{}, http.StatusServiceUnavailable
	}
	started := time.Now()
	l, err := h.cloud.consume(req.Context(), token)
	h.metrics.consume.observe(time.Since(started))
	l.generation = generation
	if err == errDenied || (id != "" && l.Role == "client") {
		return lease{}, http.StatusUnauthorized
	}
	if err != nil {
		return lease{}, http.StatusServiceUnavailable
	}
	return l, 0
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method == http.MethodGet && req.RequestURI == "/healthz" {
		h.health(w, req)
		return
	}
	id := req.Header.Get(workHeader)
	l, status := h.authorize(req, id)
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
	p := &peer{conn, l, rw.Reader}
	switch {
	case id != "":
		status = h.pair(id, p)
	case l.Role == "client":
		status = h.serveClient(p)
	default:
		status = h.serveControl(p)
	}
	if status != 0 {
		h.metrics.reject(status)
		p.SetWriteDeadline(time.Now().Add(time.Second))
		fmt.Fprintf(p, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", status, http.StatusText(status))
		p.Close()
	}
}

func (p *peer) accept() bool {
	p.SetWriteDeadline(time.Now().Add(3 * time.Second))
	_, err := io.WriteString(p, accepted)
	return err == nil
}

func (p *peer) send(data []byte) bool {
	p.SetWriteDeadline(time.Now().Add(3 * time.Second))
	_, err := p.Write(data)
	return err == nil
}
