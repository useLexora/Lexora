package tunnel

import (
	"context"
	"io"
	"net/http"
	"sync/atomic"
	"time"

	yamux "github.com/libp2p/go-yamux/v5"
)

const (
	idleTimeout      = 2 * time.Minute
	writeTimeout     = 30 * time.Second
	halfCloseTimeout = 30 * time.Second
)

type stream struct {
	client      *link
	front, back *yamux.Stream
	quotas      streamQuotas
	up, down    allowance
	cancelOpen  context.CancelFunc
	done        chan struct{}
	reason      endReason
}

func (h *Hub) quotas(c *link) streamQuotas {
	q := streamQuotas{node: &h.node, account: c.account, sessions: []*quota{c.host.session}}
	if c.host.session != c.session {
		q.sessions = append(q.sessions, c.session)
	}
	return q
}

func (h *Hub) allowStreamLocked(c *link) int {
	if _, live := c.host.clients[c]; !live || c.host.mux.IsClosed() {
		return http.StatusServiceUnavailable
	}
	if status := h.admitLocked(c.lease); status != 0 {
		return status
	}
	return h.admitLocked(c.host.lease)
}

func (h *Hub) reserve(c *link, front *yamux.Stream, cancel context.CancelFunc) (*stream, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	reset := c.pending[front.StreamID()]
	delete(c.pending, front.StreamID())
	if reset {
		h.metrics.ended[streamReset].Add(1)
		return nil, 0
	}
	if status := h.allowStreamLocked(c); status != 0 {
		return nil, status
	}
	scopes := h.quotas(c)
	if status := h.capacityLocked(scopes); status != 0 {
		return nil, status
	}
	if h.node.opening >= 128 {
		return nil, http.StatusServiceUnavailable
	}
	s := &stream{client: c, front: front, quotas: scopes, cancelOpen: cancel, done: make(chan struct{})}
	c.streams[s] = struct{}{}
	c.host.opening++
	for q := range scopes.all {
		q.opening++
	}
	return s, 0
}

// OpenStream queues the SYN locally. No Cloud call, extra TCP dial or remote
// acknowledgement is on the hot path. Check policy again after backpressure.
func (h *Hub) openStream(c *link, front *yamux.Stream) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	s, status := h.reserve(c, front, cancel)
	if s == nil {
		cancel()
		if status != 0 {
			h.metrics.reject(status)
			front.ResetWithError(uint32(status))
		}
		return
	}
	back, err := c.host.mux.OpenStream(ctx)
	cancel()
	h.mu.Lock()
	s.cancelOpen = nil
	if back != nil && c.host.pending[back.StreamID()] {
		delete(c.host.pending, back.StreamID())
		h.releaseLocked(s, streamReset)
	}
	c.host.opening--
	if c.host.opening == 0 {
		clear(c.host.pending)
	}
	if _, live := c.streams[s]; !live {
		h.mu.Unlock()
		front.Reset()
		if back != nil {
			back.Reset()
		}
		return
	}
	status = h.allowStreamLocked(c)
	if err != nil || h.node.tunnels >= h.policy.MaxTunnels {
		status = http.StatusServiceUnavailable
	} else if c.account.tunnels >= c.account.tunnelLimit(h.policy) {
		status = http.StatusTooManyRequests
	}
	if status != 0 {
		h.releaseLocked(s, openFailed)
		h.mu.Unlock()
		h.metrics.reject(status)
		front.ResetWithError(uint32(status))
		if back != nil {
			back.Reset()
		}
		return
	}
	s.back = back
	c.host.streams[s] = struct{}{}
	for q := range s.quotas.all {
		q.opening--
		q.tunnels++
	}
	h.mu.Unlock()
	h.metrics.streamOpen.observe(time.Since(start))
	go h.forward(s)
}

func (h *Hub) resetStream(c *link, id uint32) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for s := range c.streams {
		end := s.front
		if c == s.client.host {
			end = s.back
		}
		if end.StreamID() == id {
			h.releaseLocked(s, streamReset)
			return
		}
	}
	// A host can reply between sending SYN and publishing the returned ID.
	// Never retain arbitrary resets outside that bounded opening window.
	if _, pending := c.pending[id]; pending || c.opening > 0 && len(c.pending) < sessionTunnels {
		c.pending[id] = true
	}
}

func (h *Hub) releaseLocked(s *stream, reason endReason) {
	if _, live := s.client.streams[s]; !live {
		return
	}
	if s.cancelOpen != nil {
		s.cancelOpen()
	}
	h.bandwidth.remove(&s.up)
	h.bandwidth.remove(&s.down)
	delete(s.client.streams, s)
	delete(s.client.host.streams, s)
	for q := range s.quotas.all {
		if s.back == nil {
			q.opening--
		} else {
			q.tunnels--
		}
	}
	if s.back != nil && h.stopping && h.node.tunnels == 0 {
		close(h.drained)
	}
	h.metrics.ended[reason].Add(1)
	s.reason = reason
	close(s.done)
}

func (h *Hub) forward(s *stream) {
	finished := make(chan bool, 2)
	go func() { finished <- h.pipe(s, &s.down, s.front, s.back, &h.metrics.bytesOut) }()
	go func() { finished <- h.pipe(s, &s.up, s.back, s.front, &h.metrics.bytesIn) }()
	waitForFIN := func(timeout <-chan time.Time) bool {
		select {
		case clean := <-finished:
			return clean
		case <-s.done:
		case <-timeout:
		}
		return false
	}

	// A FIN only closes one direction. Keep the stream charged while the reply drains.
	reason := streamReset
	if waitForFIN(nil) && waitForFIN(time.After(halfCloseTimeout)) {
		reason = peerClosed
	}
	h.mu.Lock()
	h.releaseLocked(s, reason)
	h.mu.Unlock()
	if s.reason != peerClosed {
		s.front.Reset()
		s.back.Reset()
	}
}

func (h *Hub) pipe(s *stream, w *allowance, dst, src *yamux.Stream, counter *atomic.Uint64) bool {
	buf := make([]byte, 32*1024)
	for {
		src.SetReadDeadline(time.Now().Add(idleTimeout))
		n, err := src.Read(buf)
		for data := buf[:n]; len(data) > 0; {
			size := h.permit(s, w, len(data), len(data) == n)
			if size == 0 {
				return false
			}
			dst.SetReadDeadline(time.Now().Add(idleTimeout))
			dst.SetWriteDeadline(time.Now().Add(writeTimeout))
			written, writeErr := dst.Write(data[:size])
			counter.Add(uint64(written))
			if writeErr != nil || written == 0 {
				return false
			}
			data = data[written:]
		}
		if err != nil {
			return err == io.EOF && dst.CloseWrite() == nil
		}
	}
}
