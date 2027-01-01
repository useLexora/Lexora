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
	IdleSessions      []string `json:"idleSessions"`
	AppliedGeneration int32    `json:"appliedGeneration"`
	PolicyAgeMs       int64    `json:"policyAgeMs"`
	Version           string   `json:"version"`
	Routes            []string `json:"routes"`
	Tunnels           int      `json:"tunnels"`
	BytesIn           string   `json:"bytesIn"`
	BytesOut          string   `json:"bytesOut"`
	Rejected          uint64   `json:"rejected"`
	Sessions          []string `json:"sessions"`
	LimitRevisions    []int32  `json:"limitRevisions"`
}

type policy struct {
	DisconnectGeneration int32                    `json:"disconnectGeneration"`
	State                string                   `json:"state"`
	Revoked              []string                 `json:"revoked"`
	RevokedRoutes        []string                 `json:"revokedRoutes"`
	MaxTunnels           int                      `json:"maxTunnels"`
	MaxAccountTunnels    int                      `json:"maxAccountTunnels"`
	NodeBps              int64                    `json:"nodeBps"`
	AccountBps           int64                    `json:"accountBps"`
	SessionBps           int64                    `json:"sessionBps"`
	AccountLimits        map[string]accountLimits `json:"accountLimits"`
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

func (h *Hub) report() (report, map[string]*link) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sweepLocked(time.Now())
	sessions := make([]string, 0, len(h.sessions))
	revisions := make([]int32, 0, len(h.sessions))
	idle := make([]string, 0, h.node.clients)
	for id, q := range h.sessions {
		if q.unused() {
			continue
		}
		sessions = append(sessions, id)
		revisions = append(revisions, h.accounts[q.accountID].limits.Load().Revision)
		if q.controls == 0 && q.tunnels == 0 && q.clients > 0 {
			idle = append(idle, id)
		}
	}
	routes := make([]string, 0, len(h.routes))
	// A route can acquire a new valid host while the heartbeat is in flight.
	reported := make(map[string]*link, len(h.routes))
	for route, host := range h.routes {
		reported[route] = host
		routes = append(routes, route)
	}
	return report{
		Version:           "2",
		Routes:            routes,
		Tunnels:           h.node.tunnels,
		Sessions:          sessions,
		LimitRevisions:    revisions,
		IdleSessions:      idle,
		AppliedGeneration: h.policy.DisconnectGeneration,
		PolicyAgeMs:       h.policyAgeLocked(),
		BytesIn:           strconv.FormatUint(h.metrics.bytesIn.Load(), 10),
		BytesOut:          strconv.FormatUint(h.metrics.bytesOut.Load(), 10),
		Rejected:          h.metrics.rejected.Load(),
	}, reported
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
		p.AccountLimits != nil && len(p.AccountLimits) <= maxSessions &&
		p.MaxTunnels >= 0 && p.MaxAccountTunnels >= 0 && p.NodeBps >= 0 && p.AccountBps >= 0 && p.SessionBps >= 0
}

func (h *Hub) heartbeat(ctx context.Context) {
	p := policy{DisconnectGeneration: -1, MaxTunnels: -1, MaxAccountTunnels: -1, NodeBps: -1, AccountBps: -1, SessionBps: -1}
	snapshot, reported := h.report()
	err := h.cloud.post(ctx, "heartbeat", snapshot, &p, 4<<20)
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
	ratesChanged := p.NodeBps != h.policy.NodeBps || p.AccountBps != h.policy.AccountBps || p.SessionBps != h.policy.SessionBps
	limited := p.NodeBps > 0 || p.AccountBps > 0 || p.SessionBps > 0
	if limited {
		h.limited.Store(true)
	}
	for id, limits := range p.AccountLimits {
		if q := h.accounts[id]; q != nil && q.applyLimitsLocked(&limits, now) {
			ratesChanged = true
		}
	}
	p.AccountLimits = nil
	h.policy = p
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
		if host := reported[route]; host != nil {
			h.dropLocked(host, nodeStopped)
		}
	}
	for _, host := range h.routes {
		if h.isRevokedLocked(host.SessionID) {
			h.dropLocked(host, sessionRevoked)
			continue
		}
		for client := range host.clients {
			if h.isRevokedLocked(client.SessionID) {
				h.dropLocked(client, sessionRevoked)
			}
		}
	}
	if ratesChanged {
		h.dispatchLocked(time.Now())
	}
	if !limited {
		h.limited.Store(false)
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
