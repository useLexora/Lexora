package tunnel

import (
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"sync/atomic"
	"time"
)

const (
	workTimeout  = 6 * time.Second
	idleTimeout  = 2 * time.Minute
	writeTimeout = 30 * time.Second
)

type stream struct {
	id                  string
	host                *desktop
	client              *peer
	work                *peer
	quotas              streamQuotas
	requested, deadline time.Time
	ready               chan int
	done                chan struct{}
}

func (h *Hub) request(p *peer) (*stream, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if status := h.admitLocked(p.lease); status != 0 {
		return nil, status
	}
	c := h.routes[p.Route]
	if c == nil || c.AccountID != p.AccountID || !time.Now().Before(c.ExpiresAt) || h.node.pending >= maxPending {
		return nil, http.StatusServiceUnavailable
	}
	account, session := h.trackLocked(p.lease)
	defer h.pruneLocked(p.lease)
	if account.pending >= accountPending || c.session.pending >= sessionPending || session.pending >= sessionPending {
		return nil, http.StatusTooManyRequests
	}
	var id [16]byte
	rand.Read(id[:])
	now := time.Now()
	deadline := now.Add(workTimeout)
	if p.ExpiresAt.Before(deadline) {
		deadline = p.ExpiresAt
	}
	s := &stream{requested: now, deadline: deadline,
		id: hex.EncodeToString(id[:]), host: c, client: p, ready: make(chan int, 1), done: make(chan struct{}),
		quotas: streamQuotas{node: &h.node, account: account, sessions: []*quota{c.session}},
	}
	if session != c.session {
		s.quotas.sessions = append(s.quotas.sessions, session)
	}
	if status := h.capacityLocked(s); status != 0 {
		return nil, status
	}
	select {
	case c.requests <- id:
	default:
		return nil, http.StatusTooManyRequests
	}
	for q := range s.quotas.all {
		q.pending++
	}
	c.streams[s] = struct{}{}
	h.pending[s.id] = s
	return s, 0
}

func (h *Hub) pair(id string, p *peer) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.pending[id]
	if s == nil || p.Route != s.host.Route || p.SessionID != s.host.SessionID || p.AccountID != s.host.AccountID {
		return http.StatusUnauthorized
	}
	if status := h.admitLocked(p.lease); status != 0 {
		return status
	}
	now := time.Now()
	if !now.Before(s.deadline) {
		h.releaseLocked(s, http.StatusServiceUnavailable, matchTimeout)
		return http.StatusServiceUnavailable
	}
	if !now.Before(s.host.ExpiresAt) {
		h.releaseLocked(s, http.StatusServiceUnavailable, leaseExpired)
		return http.StatusServiceUnavailable
	}
	if status := h.capacityLocked(s); status != 0 {
		h.releaseLocked(s, status, capacityRejected)
		return status
	}
	delete(h.pending, id)
	for q := range s.quotas.all {
		q.pending--
		q.tunnels++
	}
	h.metrics.match.observe(time.Since(s.requested))
	s.work = p
	s.ready <- 0
	return 0
}

func (h *Hub) releaseLocked(s *stream, status int, reason endReason) {
	if _, ok := s.host.streams[s]; !ok {
		return
	}
	delete(s.host.streams, s)
	h.metrics.ended[reason].Add(1)
	close(s.done)
	if s.work == nil {
		delete(h.pending, s.id)
		for q := range s.quotas.all {
			q.pending--
		}
		s.ready <- status
	} else {
		for q := range s.quotas.all {
			q.tunnels--
		}
		h.closing = append(h.closing, s.client.Conn, s.work.Conn)
		if h.stopping && h.node.tunnels == 0 {
			close(h.drained)
		}
	}
	h.pruneLocked(s.client.lease)
}

func (h *Hub) serveClient(p *peer) int {
	s, status := h.request(p)
	if status != 0 {
		return status
	}
	finish := func(reason endReason) {
		h.mu.Lock()
		defer h.unlockAndClose()
		h.releaseLocked(s, http.StatusServiceUnavailable, reason)
	}
	disconnect := func() { finish(peerClosed) }
	incoming := make(chan struct{})
	p.SetReadDeadline(time.Now().Add(idleTimeout))
	go func() {
		defer close(incoming)
		if _, err := p.reader.Peek(1); err != nil {
			disconnect()
		}
	}()
	wait := time.AfterFunc(time.Until(s.deadline), func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.pending[s.id] == s {
			h.releaseLocked(s, http.StatusServiceUnavailable, matchTimeout)
		}
	})
	status = <-s.ready
	wait.Stop()
	if status != 0 {
		return status
	}
	defer disconnect()
	expiry := time.AfterFunc(min(time.Until(p.ExpiresAt), time.Until(s.work.ExpiresAt)), func() { finish(leaseExpired) })
	defer expiry.Stop()
	if !s.work.accept() || !p.accept() {
		return 0
	}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		h.pipe(s, p, s.work, &h.metrics.bytesOut)
		disconnect()
	}()
	<-incoming
	h.pipe(s, s.work, p, &h.metrics.bytesIn)
	disconnect()
	<-finished
	return 0
}

func (h *Hub) pipe(s *stream, dst, src *peer, counter *atomic.Uint64) {
	buf := make([]byte, 32*1024)
	for {
		src.SetReadDeadline(time.Now().Add(idleTimeout))
		n, err := src.reader.Read(buf)
		for data := buf[:n]; len(data) > 0; {
			size, delay := h.permit(s, len(data))
			if size == 0 {
				return
			}
			if delay > 0 {
				started := time.Now()
				select {
				case <-s.done:
					return
				case <-time.After(delay):
					h.metrics.throttle.observe(time.Since(started))
					continue
				}
			}
			dst.SetReadDeadline(time.Now().Add(idleTimeout))
			dst.SetWriteDeadline(time.Now().Add(writeTimeout))
			written, writeErr := dst.Write(data[:size])
			counter.Add(uint64(written))
			if writeErr != nil {
				return
			}
			data = data[written:]
		}
		if err != nil {
			return
		}
	}
}
