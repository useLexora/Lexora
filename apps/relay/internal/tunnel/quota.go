package tunnel

import (
	"math"
	"net/http"
	"time"
)

const (
	maxControls     = 1024
	accountControls = 32
	sessionControls = 8
	maxPending      = 128
	accountPending  = 16
	sessionPending  = 8
	sessionTunnels  = 24
)

type quota struct {
	accountID string
	controls  int
	pending   int
	tunnels   int
	traffic   bucket
}

type streamQuotas struct {
	node, account *quota
	sessions      []*quota
}

func (q streamQuotas) all(yield func(*quota) bool) {
	if !yield(q.node) || !yield(q.account) {
		return
	}
	for _, session := range q.sessions {
		if !yield(session) {
			return
		}
	}
}

func (h *Hub) trackLocked(l lease) (*quota, *quota) {
	if h.accounts[l.AccountID] == nil {
		h.accounts[l.AccountID] = &quota{}
	}
	if h.sessions[l.SessionID] == nil {
		h.sessions[l.SessionID] = &quota{accountID: l.AccountID}
	}
	return h.accounts[l.AccountID], h.sessions[l.SessionID]
}

func (h *Hub) pruneLocked(l lease) {
	if q := h.sessions[l.SessionID]; q.controls+q.tunnels+q.pending == 0 {
		delete(h.sessions, l.SessionID)
	}
	if q := h.accounts[l.AccountID]; q.controls+q.tunnels+q.pending == 0 {
		delete(h.accounts, l.AccountID)
	}
}

func (h *Hub) capacityLocked(s *stream) int {
	if h.node.tunnels >= h.policy.MaxTunnels {
		return http.StatusServiceUnavailable
	}
	if s.host.account.tunnels >= h.policy.MaxAccountTunnels {
		return http.StatusTooManyRequests
	}
	for _, q := range s.quotas.sessions {
		if q.tunnels >= sessionTunnels {
			return http.StatusTooManyRequests
		}
	}
	return 0
}

type bucket struct {
	rate   int64
	last   time.Time
	credit float64
}

func (b *bucket) refill(now time.Time, rate int64) int {
	if b.rate != rate {
		*b = bucket{rate: rate, last: now}
	}
	if rate == 0 {
		return math.MaxInt
	}
	burst := max(1, int(min(rate/10, 1<<20)))
	b.credit = min(float64(burst), b.credit+now.Sub(b.last).Seconds()*float64(rate))
	b.last = now
	return burst
}

// Charge each distinct scope once, atomically across both directions.
func (h *Hub) permit(s *stream, size int) (int, time.Duration) {
	if !h.limited.Load() {
		select {
		case <-s.done:
			return 0, 0
		default:
			return size, 0
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, active := s.host.streams[s]; !active {
		return 0, 0
	}
	now := time.Now()
	for q := range s.quotas.all {
		rate := h.policy.SessionBps
		switch q {
		case &h.node:
			rate = h.policy.NodeBps
		case s.host.account:
			rate = h.policy.AccountBps
		}
		size = min(size, q.traffic.refill(now, rate))
	}
	var delay time.Duration
	for q := range s.quotas.all {
		b := &q.traffic
		if b.rate > 0 && b.credit < float64(size) {
			delay = max(delay, time.Duration(math.Ceil((float64(size)-b.credit)*1e9/float64(b.rate))))
		}
	}
	if delay == 0 {
		for q := range s.quotas.all {
			if q.traffic.rate > 0 {
				q.traffic.credit -= float64(size)
			}
		}
	}
	return size, delay
}
