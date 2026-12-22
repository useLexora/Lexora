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
	leaseExpired
	sessionRevoked
	nodeStopped
	openFailed
	streamReset
	linkClosed
)

var reasons = [...]string{"peer_closed", "lease_expired", "revoked", "stopped", "open_failed", "stream_reset", "link_closed"}

var bounds = [...]int64{5, 10, 25, 50, 100, 250, 500, 1000, 2000, 4000, 5500, 8000, 11000}

type timing struct {
	count   atomic.Uint64
	micros  atomic.Uint64
	buckets [len(bounds) + 1]atomic.Uint64
}

func (t *timing) observe(d time.Duration) {
	i := 0
	for i < len(bounds) && d > time.Duration(bounds[i])*time.Millisecond {
		i++
	}
	t.buckets[i].Add(1)
	t.micros.Add(uint64(max(0, d.Microseconds())))
	t.count.Add(1)
}

func (t *timing) summary() slog.Value {
	var values [len(bounds) + 1]uint64
	for i := range t.buckets {
		values[i] = t.buckets[i].Load()
	}
	return slog.GroupValue(slog.Uint64("count", t.count.Load()), slog.Uint64("total_us", t.micros.Load()), slog.Any("buckets", values))
}

type metrics struct {
	bytesIn, bytesOut, rejected, heartbeatFailures  atomic.Uint64
	badRequest, denied, conflict, full, unavailable atomic.Uint64
	ended                                           [len(reasons)]atomic.Uint64
	consume, streamOpen, throttle                   timing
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
	controls, clients, active := len(h.routes), h.node.clients, h.node.tunnels
	q := &h.bandwidth
	queue := slog.Group("bandwidth_queue", "directions", q.deadlines.Len(), "accounts", q.accounts.Len(),
		"peak", q.peak, "expired", q.expired, "short_grants", q.bypassed)
	var rtt timing
	for _, c := range h.routes {
		if c.mux != nil && c.mux.RTT() > 0 {
			rtt.observe(c.mux.RTT())
		}
	}
	state, age := h.policy.State, h.policyAgeLocked()
	h.mu.Unlock()
	m := &h.metrics
	ended := make([]slog.Attr, 0, len(reasons))
	for i, key := range reasons {
		ended = append(ended, slog.Uint64(key, m.ended[i].Load()))
	}
	slog.Info("relay totals", "state", state, "policy_age_ms", age, "heartbeat_failures", m.heartbeatFailures.Load(),
		"controls", controls, "clients", clients, "tunnels", active, "window_bytes", h.windows.Load(),
		"bytes_in", m.bytesIn.Load(), "bytes_out", m.bytesOut.Load(),
		"bounds_ms", bounds, "consume", m.consume.summary(), "stream_open", m.streamOpen.summary(),
		"throttle_wait", m.throttle.summary(), "host_rtt_snapshot", rtt.summary(), queue,
		"ended", slog.GroupValue(ended...),
		slog.Group("rejected", "bad_request", m.badRequest.Load(), "denied", m.denied.Load(), "conflict", m.conflict.Load(), "capacity", m.full.Load(), "unavailable", m.unavailable.Load()))
}
