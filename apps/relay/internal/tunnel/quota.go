package tunnel

import (
	"container/list"
	"net/http"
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
	accountID string
	controls  int
	clients   int
	opening   int
	tunnels   int
	traffic   bucket
	turn      *list.Element
	waiting   list.List
	sparse    activity
	deficit   int
	lastTurn  time.Time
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
	if scopes.account.tunnels+scopes.account.opening >= h.policy.MaxAccountTunnels {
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
	return q.unused() && (q.traffic.rate == 0 || now.Sub(q.traffic.last) >= time.Second)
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
