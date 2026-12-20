package tunnel

import (
	"log/slog"
	"net/http"
	"sync/atomic"
	"time"
)

type endReason int

const (
	peerClosed endReason = iota
	hostClosed
	leaseExpired
	matchTimeout
	capacityRejected
	sessionRevoked
	nodeStopped
)

var reasons = [...]string{"peer_closed", "host_closed", "lease_expired", "match_timeout", "capacity", "revoked", "stopped"}

type timing struct {
	count  atomic.Uint64
	micros atomic.Uint64
}

func (t *timing) observe(d time.Duration) {
	t.micros.Add(uint64(d.Microseconds()))
	t.count.Add(1)
}

func (t *timing) summary() slog.Value {
	return slog.GroupValue(slog.Uint64("count", t.count.Load()), slog.Uint64("total_us", t.micros.Load()))
}

type metrics struct {
	bytesIn, bytesOut, rejected                     atomic.Uint64
	heartbeatFailures                               atomic.Uint64
	badRequest, denied, conflict, full, unavailable atomic.Uint64
	ended                                           [len(reasons)]atomic.Uint64
	consume, match, throttle                        timing
}

func (m *metrics) reject(status int) {
	m.rejected.Add(1)
	switch status {
	case http.StatusBadRequest:
		m.badRequest.Add(1)
	case http.StatusUnauthorized:
		m.denied.Add(1)
	case http.StatusConflict:
		m.conflict.Add(1)
	case http.StatusTooManyRequests:
		m.full.Add(1)
	default:
		m.unavailable.Add(1)
	}
}

func (h *Hub) logMetrics() {
	h.mu.Lock()
	controls, pending, active := len(h.routes), h.node.pending, h.node.tunnels
	state, age := h.policy.State, h.policyAgeLocked()
	h.mu.Unlock()
	m := &h.metrics
	ended := make([]slog.Attr, 0, len(reasons))
	for i, key := range reasons {
		ended = append(ended, slog.Uint64(key, m.ended[i].Load()))
	}
	slog.Info("relay totals", "state", state, "policy_age_ms", age, "heartbeat_failures", m.heartbeatFailures.Load(),
		"controls", controls, "pending", pending, "tunnels", active,
		"bytes_in", m.bytesIn.Load(), "bytes_out", m.bytesOut.Load(),
		"consume", m.consume.summary(), "match", m.match.summary(), "throttle_wait", m.throttle.summary(),
		"ended", slog.GroupValue(ended...),
		slog.Group("rejected", "bad_request", m.badRequest.Load(), "denied", m.denied.Load(), "conflict", m.conflict.Load(), "capacity", m.full.Load(), "unavailable", m.unavailable.Load()))
}
