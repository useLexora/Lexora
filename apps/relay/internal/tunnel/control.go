package tunnel

import (
	"net/http"
	"time"
)

const pingInterval = 10 * time.Second

type desktop struct {
	*peer
	account  *quota
	session  *quota
	requests chan [16]byte
	streams  map[*stream]struct{}
}

func (h *Hub) register(p *peer) (*desktop, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if status := h.admitLocked(p.lease); status != 0 {
		return nil, status
	}
	if h.routes[p.Route] != nil {
		return nil, http.StatusConflict
	}
	if len(h.routes) >= maxControls {
		return nil, http.StatusServiceUnavailable
	}
	account, session := h.trackLocked(p.lease)
	if account.controls >= accountControls || session.controls >= sessionControls {
		h.pruneLocked(p.lease)
		return nil, http.StatusTooManyRequests
	}
	c := &desktop{peer: p, account: account, session: session, requests: make(chan [16]byte, sessionPending), streams: make(map[*stream]struct{})}
	h.routes[p.Route] = c
	account.controls++
	session.controls++
	return c, 0
}

func (h *Hub) dropLocked(c *desktop, reason endReason) {
	if h.routes[c.Route] != c {
		return
	}
	delete(h.routes, c.Route)
	h.closing = append(h.closing, c.Conn)
	for s := range c.streams {
		h.releaseLocked(s, http.StatusServiceUnavailable, reason)
	}
	c.account.controls--
	c.session.controls--
	h.pruneLocked(c.lease)
}

func (h *Hub) serveControl(p *peer) int {
	c, status := h.register(p)
	if status != 0 {
		return status
	}
	disconnect := func() {
		h.mu.Lock()
		defer h.unlockAndClose()
		h.dropLocked(c, hostClosed)
	}
	defer disconnect()
	expiry := time.AfterFunc(time.Until(c.ExpiresAt), disconnect)
	defer expiry.Stop()
	if !c.accept() {
		return 0
	}
	pong := make(chan struct{}, 1)
	go func() {
		defer close(pong)
		for {
			b, err := c.reader.ReadByte()
			if err != nil || b != 0 {
				return
			}
			select {
			case pong <- struct{}{}:
			default:
				return
			}
		}
	}()
	tick := time.NewTicker(pingInterval)
	defer tick.Stop()
	awaiting := true
	if !c.send([]byte{0}) {
		return 0
	}
	for {
		select {
		case _, ok := <-pong:
			if !ok || !awaiting {
				return 0
			}
			awaiting = false
		case <-tick.C:
			if awaiting || !c.send([]byte{0}) {
				return 0
			}
			awaiting = true
		case id := <-c.requests:
			if !c.send(append([]byte{1}, id[:]...)) {
				return 0
			}
		}
	}
}
