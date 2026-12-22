package tunnel

import (
	"context"
	"net"
	"net/http"
	"strconv"
	"time"
)

const (
	heartbeatInterval = 5 * time.Second
	controlGrace      = 15 * time.Second
	maxSessions       = 4096
)

type report struct {
	PendingSessions   []string `json:"pendingSessions"`
	AppliedGeneration int32    `json:"appliedGeneration"`
	PolicyAgeMs       int64    `json:"policyAgeMs"`
	Version           string   `json:"version"`
	Routes            []string `json:"routes"`
	Tunnels           int      `json:"tunnels"`
	BytesIn           string   `json:"bytesIn"`
	BytesOut          string   `json:"bytesOut"`
	Rejected          uint64   `json:"rejected"`
	Sessions          []string `json:"sessions"`
}

type policy struct {
	DisconnectGeneration int32    `json:"disconnectGeneration"`
	State                string   `json:"state"`
	Revoked              []string `json:"revoked"`
	RevokedRoutes        []string `json:"revokedRoutes"`
	MaxTunnels           int      `json:"maxTunnels"`
	MaxAccountTunnels    int      `json:"maxAccountTunnels"`
	NodeBps              int64    `json:"nodeBps"`
	AccountBps           int64    `json:"accountBps"`
	SessionBps           int64    `json:"sessionBps"`
}

func startHub(c control) *Hub {
	ctx, cancel := context.WithCancel(context.Background())
	h := newHub(c, cancel)
	h.heartbeat(ctx)
	go func() {
		tick := time.NewTicker(heartbeatInterval)
		defer tick.Stop()
		stats := time.NewTicker(time.Minute)
		defer stats.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				h.heartbeat(ctx)
			case <-stats.C:
				h.logMetrics()
			}
		}
	}()
	return h
}

func (h *Hub) policyAgeLocked() int64 {
	remaining := time.Until(h.validUntil)
	if remaining <= 0 || h.stopping {
		return -1
	}
	return (controlGrace - remaining).Milliseconds()
}

func (h *Hub) health(w http.ResponseWriter, r *http.Request) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	h.mu.Lock()
	ready := h.policyAgeLocked() >= 0
	h.mu.Unlock()
	if !ready {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (h *Hub) report() report {
	h.mu.Lock()
	defer h.mu.Unlock()
	sessions := make([]string, 0, len(h.sessions))
	pending := make([]string, 0, h.node.pending)
	for id, q := range h.sessions {
		sessions = append(sessions, id)
		if q.controls == 0 && q.tunnels == 0 && q.pending > 0 {
			pending = append(pending, id)
		}
	}
	routes := make([]string, 0, len(h.routes))
	for route := range h.routes {
		routes = append(routes, route)
	}
	return report{
		Version:           "1",
		Routes:            routes,
		Tunnels:           h.node.tunnels,
		Sessions:          sessions,
		PendingSessions:   pending,
		AppliedGeneration: h.policy.DisconnectGeneration,
		PolicyAgeMs:       h.policyAgeLocked(),
		BytesIn:           strconv.FormatUint(h.metrics.bytesIn.Load(), 10),
		BytesOut:          strconv.FormatUint(h.metrics.bytesOut.Load(), 10),
		Rejected:          h.metrics.rejected.Load(),
	}
}

func (p policy) valid() bool {
	if p.DisconnectGeneration < 0 {
		return false
	}
	if p.State == "disabled" {
		return true
	}
	return (p.State == "online" || p.State == "draining") && p.Revoked != nil && len(p.Revoked) <= maxSessions &&
		p.RevokedRoutes != nil && len(p.RevokedRoutes) <= maxControls &&
		p.MaxTunnels >= 0 && p.MaxAccountTunnels >= 0 && p.NodeBps >= 0 && p.AccountBps >= 0 && p.SessionBps >= 0
}

func (h *Hub) heartbeat(ctx context.Context) {
	p := policy{DisconnectGeneration: -1, MaxTunnels: -1, MaxAccountTunnels: -1, NodeBps: -1, AccountBps: -1, SessionBps: -1}
	err := h.cloud.post(ctx, "heartbeat", h.report(), &p, 4<<20)
	h.mu.Lock()
	defer h.unlockAndClose()
	if ctx.Err() != nil {
		return
	}
	if err != nil || !p.valid() || p.DisconnectGeneration < h.policy.DisconnectGeneration {
		h.metrics.heartbeatFailures.Add(1)
		if err == errDenied || (err == nil && p.State == "disabled") {
			h.disableLocked()
		}
		return
	}
	now := time.Now()
	if p.State == "disabled" || p.DisconnectGeneration != h.policy.DisconnectGeneration || !now.Before(h.validUntil) {
		h.disableLocked()
	}
	h.validUntil = now.Add(controlGrace)
	if h.watchdog != nil {
		h.watchdog.Stop()
	}
	h.watchdog = time.AfterFunc(controlGrace, func() {
		h.mu.Lock()
		defer h.unlockAndClose()
		if !time.Now().Before(h.validUntil) {
			h.disableLocked()
		}
	})
	h.policy = p
	h.limited.Store(p.NodeBps > 0 || p.AccountBps > 0 || p.SessionBps > 0)
	for id, expiry := range h.revoked {
		if !now.Before(expiry) {
			delete(h.revoked, id)
		}
	}
	// A consume request already in flight may return after the revocation.
	for _, id := range p.Revoked {
		h.revoked[id] = h.validUntil
	}
	for _, route := range p.RevokedRoutes {
		if host := h.routes[route]; host != nil {
			h.dropLocked(host, nodeStopped)
		}
	}
	for _, host := range h.routes {
		if h.isRevokedLocked(host.SessionID) {
			h.dropLocked(host, sessionRevoked)
			continue
		}
		for s := range host.streams {
			if h.isRevokedLocked(s.client.SessionID) {
				h.releaseLocked(s, http.StatusServiceUnavailable, sessionRevoked)
			} else if p.State == "draining" && s.work == nil {
				h.releaseLocked(s, http.StatusServiceUnavailable, nodeStopped)
			}
		}
	}
}

func (h *Hub) isRevokedLocked(id string) bool {
	_, revoked := h.revoked[id]
	return revoked
}

func (h *Hub) disableLocked() {
	h.validUntil = time.Time{}
	h.policy.State = "disabled"
	if h.watchdog != nil {
		h.watchdog.Stop()
	}
	for _, host := range h.routes {
		h.dropLocked(host, nodeStopped)
	}
}
