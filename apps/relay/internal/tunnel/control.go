package tunnel

import (
	"net"
	"net/http"

	yamux "github.com/libp2p/go-yamux/v5"
)

// A physical link is authenticated once. A client belongs to one specific
// live host, never to a route that could be rebound beneath an open stream.
type link struct {
	lease
	conn             net.Conn
	mux              *yamux.Session
	account, session *quota

	clients map[*link]struct{} // host only
	host    *link
	streams map[*stream]struct{}
	// Client SYNs awaiting admission, or host resets racing OpenStream.
	// A true entry means the peer reset the stream before registration.
	pending map[uint32]bool
	opening int
}

func (h *Hub) register(l lease, conn net.Conn) (*link, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if status := h.admitLocked(l); status != 0 {
		return nil, status
	}
	parent := h.routes[l.Route]
	account, session := h.trackLocked(l)
	defer h.pruneLocked(l)
	c := &link{lease: l, conn: conn, account: account, session: session,
		streams: make(map[*stream]struct{}), pending: make(map[uint32]bool)}
	if l.Role == "host" {
		if parent != nil {
			return nil, http.StatusConflict
		}
		if len(h.routes) >= maxControls {
			return nil, http.StatusServiceUnavailable
		}
		if account.controls >= accountControls || session.controls >= sessionControls {
			return nil, http.StatusTooManyRequests
		}
		c.clients = make(map[*link]struct{})
		h.routes[l.Route] = c
		account.controls++
		session.controls++
	} else {
		if parent == nil || parent.AccountID != l.AccountID || parent.mux == nil || parent.mux.IsClosed() ||
			h.admitLocked(parent.lease) != 0 || h.node.clients >= maxClients {
			return nil, http.StatusServiceUnavailable
		}
		if account.clients >= accountClients || session.clients >= sessionClients {
			return nil, http.StatusTooManyRequests
		}
		c.host = parent
		if status := h.capacityLocked(h.quotas(c)); status != 0 {
			return nil, status
		}
		parent.clients[c] = struct{}{}
		h.node.clients++
		account.clients++
		session.clients++
	}
	return c, 0
}

func (h *Hub) drop(c *link, reason endReason) {
	h.mu.Lock()
	defer h.unlockAndClose()
	h.dropLocked(c, reason)
}

func (h *Hub) dropLocked(c *link, reason endReason) {
	if c.host == nil {
		if h.routes[c.Route] != c {
			return
		}
		delete(h.routes, c.Route)
		for child := range c.clients {
			h.dropLocked(child, reason)
		}
		c.account.controls--
		c.session.controls--
	} else {
		if _, ok := c.host.clients[c]; !ok {
			return
		}
		delete(c.host.clients, c)
		for s := range c.streams {
			h.releaseLocked(s, reason)
		}
		h.node.clients--
		c.account.clients--
		c.session.clients--
	}
	h.closing = append(h.closing, c.conn)
	h.pruneLocked(c.lease)
}
