package tunnel

import (
	"context"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

type Hub struct {
	cloud    control
	cancel   context.CancelFunc
	auth     chan struct{}
	workAuth chan struct{}
	metrics  metrics
	limited  atomic.Bool

	mu         sync.Mutex
	stopping   bool
	drained    chan struct{}
	closing    []net.Conn
	policy     policy
	validUntil time.Time
	watchdog   *time.Timer
	revoked    map[string]time.Time
	routes     map[string]*desktop
	pending    map[string]*stream
	node       quota
	accounts   map[string]*quota
	sessions   map[string]*quota
}

func newHub(cloud control, cancel context.CancelFunc) *Hub {
	return &Hub{
		cloud:    cloud,
		cancel:   cancel,
		drained:  make(chan struct{}),
		policy:   policy{DisconnectGeneration: -1},
		auth:     make(chan struct{}, 128),
		workAuth: make(chan struct{}, 64),
		revoked:  make(map[string]time.Time),
		routes:   make(map[string]*desktop),
		pending:  make(map[string]*stream),
		accounts: make(map[string]*quota),
		sessions: make(map[string]*quota),
	}
}

func (h *Hub) availableLocked() bool {
	return !h.stopping && (h.policy.State == "online" || h.policy.State == "draining") && time.Now().Before(h.validUntil)
}

func (h *Hub) admitLocked(l lease) int {
	if !h.availableLocked() || l.generation != h.policy.DisconnectGeneration || (l.Role == "client" && h.policy.State != "online") {
		return http.StatusServiceUnavailable
	}
	if h.isRevokedLocked(l.SessionID) || !time.Now().Before(l.ExpiresAt) {
		return http.StatusUnauthorized
	}
	if q := h.sessions[l.SessionID]; q != nil {
		if q.accountID != l.AccountID {
			return http.StatusUnauthorized
		}
	} else if len(h.sessions) >= maxSessions {
		return http.StatusServiceUnavailable
	}
	return 0
}

func (h *Hub) unlockAndClose() {
	conns := h.closing
	h.closing = nil
	h.mu.Unlock()
	for _, conn := range conns {
		conn.Close()
	}
}

func (h *Hub) Shutdown(ctx context.Context) error {
	h.mu.Lock()
	h.stopping = true
	for _, s := range h.pending {
		h.releaseLocked(s, http.StatusServiceUnavailable, nodeStopped)
	}
	active := h.node.tunnels > 0
	h.unlockAndClose()
	defer h.Close()
	if active {
		select {
		case <-h.drained:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

func (h *Hub) Close() {
	h.cancel()
	h.mu.Lock()
	defer h.unlockAndClose()
	h.stopping = true
	h.disableLocked()
}
