package tunnel

import (
	"container/list"
	"net/http"
	"sync/atomic"
	"time"
)

const (
	maxControls     = 1024
	accountControls = 32
	sessionControls = 8
	maxClients      = 1024
	accountClients  = 32
	sessionClients  = 8
	sessionTunnels  = 24
)

type quota struct {
	accountID   string
	limits      atomic.Pointer[accountLimits]
	retainUntil time.Time
	controls    int
	clients     int
	opening     int
	tunnels     int
	traffic     bucket
	turn        *list.Element
	waiting     list.List
	sparse      activity
	deficit     int
	lastTurn    time.Time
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

// Heartbeats and ticket consumption can complete in either order. Publish a
// single immutable snapshot for all links, including the unlocked fast path.
func (q *quota) applyLimitsLocked(next *accountLimits, now time.Time) bool {
	prev := q.limits.Load()
	if prev != nil && prev.Revision >= next.Revision {
		return false
	}
	q.limits.Store(next)
	if next.Revision > 0 {
		// Retain the revision across quick disconnects while older grants may be in flight.
		q.retainUntil = now.Add(controlGrace)
	}
	if prev != nil && prev.Bps != next.Bps {
		q.deficit = 0
		return true
	}
	return false
}

func (q *quota) tunnelLimit(p policy) int {
	if cap := q.limits.Load().Tunnels; cap > 0 {
		return min(cap, p.MaxAccountTunnels)
	}
	return p.MaxAccountTunnels
}

func (q *quota) rate(p policy) int64 {
	if cap := q.limits.Load().Bps; cap > 0 && (p.AccountBps == 0 || cap < p.AccountBps) {
		return cap
	}
	return p.AccountBps
}

func (h *Hub) trackLocked(l lease) (*quota, *quota) {
	if h.accounts[l.AccountID] == nil {
		h.accounts[l.AccountID] = &quota{}
	}
	now := time.Now()
	if h.accounts[l.AccountID].applyLimitsLocked(l.Limits, now) {
		h.dispatchLocked(now)
	}
	if h.sessions[l.SessionID] == nil {
		h.sessions[l.SessionID] = &quota{accountID: l.AccountID}
	}
	return h.accounts[l.AccountID], h.sessions[l.SessionID]
}

func (h *Hub) pruneLocked(l lease) {
	now := time.Now()
	if h.sessions[l.SessionID].disposable(now) {
		delete(h.sessions, l.SessionID)
	}
	if h.accounts[l.AccountID].disposable(now) {
		delete(h.accounts, l.AccountID)
	}
}

func (h *Hub) capacityLocked(scopes streamQuotas) int {
	if h.node.tunnels+h.node.opening >= h.policy.MaxTunnels {
		return http.StatusServiceUnavailable
	}
	if scopes.account.tunnels+scopes.account.opening >= scopes.account.tunnelLimit(h.policy) {
		return http.StatusTooManyRequests
	}
	for _, q := range scopes.sessions {
		if q.tunnels+q.opening >= sessionTunnels {
			return http.StatusTooManyRequests
		}
	}
	return 0
}

func (q *quota) unused() bool { return q.controls == 0 && q.clients == 0 }

// Retain depleted buckets across quick reconnects, not as live sessions. Even a
// 1 byte/s bucket is full again after a second.
func (q *quota) disposable(now time.Time) bool {
	return q.unused() && !now.Before(q.retainUntil) && (q.traffic.rate == 0 || now.Sub(q.traffic.last) >= time.Second)
}

func (h *Hub) sweepLocked(now time.Time) {
	for _, m := range []map[string]*quota{h.sessions, h.accounts} {
		for id, q := range m {
			if q.disposable(now) {
				delete(m, id)
			}
		}
	}
}
