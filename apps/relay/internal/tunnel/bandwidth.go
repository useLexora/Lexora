package tunnel

import (
	"container/list"
	"math"
	"time"
)

const (
	burstPeriod  = time.Second / 10
	turnPeriod   = burstPeriod / 10
	shortWrite   = 8 << 10
	queueTick    = 2 * time.Millisecond
	maxQueueWait = 10 * time.Second
)

type bucket struct {
	rate          int64
	last          time.Time
	credit, quick float64
	queued        int
}

func (b *bucket) burst() int       { return max(1, int(min(b.rate/10, 1<<20))) }
func (b *bucket) reserve() float64 { return float64(min(shortWrite, b.burst()/2)) }

func (b *bucket) refill(now time.Time, rate int64) {
	if rate != b.rate {
		b.rate = rate
		if b.last.IsZero() {
			b.credit = float64(min(32<<10, b.burst()))
			b.quick = b.reserve()
		}
		b.last = now
	}
	if rate == 0 {
		return
	}
	add := now.Sub(b.last).Seconds() * float64(rate)
	b.credit = min(float64(b.burst()), b.credit+add)
	b.quick = min(b.reserve(), b.quick+add/2)
	b.last = now
}

func (q streamQuotas) prepare(now time.Time, p policy) {
	q.node.traffic.refill(now, p.NodeBps)
	q.account.traffic.refill(now, q.account.rate(p))
	for _, session := range q.sessions {
		session.traffic.refill(now, p.SessionBps)
	}
}

// Priority is a sub-budget, never extra bytes. At most half the sustained
// rate may skip the rotation; regular grants leave space for sparse writes.
type grantKind uint8

const (
	immediate grantKind = iota
	priority
	regular
)

func (b *bucket) allows(n int, kind grantKind) bool {
	if b.rate == 0 {
		return true
	}
	switch kind {
	case priority:
		return b.quick >= float64(n) && b.credit >= float64(n)
	case regular:
		return b.credit >= float64(n)+b.reserve()
	default:
		// Only a shared, congested scope needs to hold this write back.
		// Leave room for queued turns and priority before skipping ahead.
		if b.queued != 0 {
			return b.credit >= float64(n+b.burst()/2)+b.reserve()
		}
		return b.credit >= float64(n)
	}
}

func (q streamQuotas) allows(n int, kind grantKind) bool {
	for scope := range q.all {
		if !scope.traffic.allows(n, kind) {
			return false
		}
	}
	return true
}

func (q streamQuotas) spend(n int, kind grantKind) {
	for scope := range q.all {
		b := &scope.traffic
		if b.rate > 0 {
			b.credit -= float64(n)
			if kind == priority {
				b.quick -= float64(n)
			}
		}
	}
}

// A small Read is not a sparse flow. Charge consecutive reads, including
// across streams on the same account. Once backlogged, require a full
// bucket interval of inactivity to regain priority. Waiting isn't idle.
type activity struct {
	last  time.Time
	bytes int
}

func (a *activity) withinBurst(now time.Time, n int) bool {
	idle := now.Sub(a.last)
	if idle >= burstPeriod || a.bytes <= shortWrite && idle >= turnPeriod {
		a.bytes = 0
	}
	a.last = now
	a.bytes = min(shortWrite+1, a.bytes+n)
	return a.bytes <= shortWrite
}

// One outstanding request per direction. Payload stays in pipe; neither I/O
// nor an unbuffered send is allowed under the hub lock.
type allowance struct {
	stream              *stream
	demand              activity
	size                int
	since               time.Time
	ready               chan int
	turn, expiry, short *list.Element
}

type bandwidthQueue struct {
	accounts, deadlines, short list.List
	timer                      *time.Timer
	armed                      bool
	peak                       int
	expired, bypassed          uint64
}

func (q *bandwidthQueue) push(w *allowance, small bool) {
	for scope := range w.stream.quotas.all {
		scope.traffic.queued++
	}
	a := w.stream.quotas.account
	if a.turn == nil {
		// A short read may have left part of this account's quantum unused.
		// Complete it, but never bank credit across idle periods.
		if a.deficit > 0 && w.since.Sub(a.lastTurn) < burstPeriod {
			a.turn = q.accounts.PushFront(a)
		} else {
			a.deficit = 0
			a.turn = q.accounts.PushBack(a)
		}
	}
	w.turn = a.waiting.PushBack(w)
	w.expiry = q.deadlines.PushBack(w)
	if small {
		w.short = q.short.PushBack(w)
	}
	q.peak = max(q.peak, q.deadlines.Len())
}

func (q *bandwidthQueue) remove(w *allowance) {
	if w.turn == nil {
		return
	}
	for scope := range w.stream.quotas.all {
		scope.traffic.queued--
	}
	a := w.stream.quotas.account
	a.waiting.Remove(w.turn)
	q.deadlines.Remove(w.expiry)
	w.turn, w.expiry = nil, nil
	if w.short != nil {
		q.short.Remove(w.short)
		w.short = nil
	}
	if a.waiting.Len() == 0 {
		q.accounts.Remove(a.turn)
		a.turn = nil
	}
}

func (h *Hub) permit(s *stream, w *allowance, size int, first bool) int {
	if !h.limited.Load() && s.quotas.account.limits.Load().Bps == 0 {
		select {
		case <-s.done:
			return 0
		default:
			return size
		}
	}
	h.mu.Lock()
	if _, live := s.client.streams[s]; !live {
		h.mu.Unlock()
		return 0
	}
	now := time.Now()
	q, scopes := &h.bandwidth, s.quotas
	scopes.prepare(now, h.policy)
	a := scopes.account
	small := first && w.demand.withinBurst(now, size) && a.sparse.withinBurst(now, size)
	if scopes.allows(size, immediate) {
		if a.turn == nil {
			a.deficit = 0
		}
		scopes.spend(size, immediate)
		h.mu.Unlock()
		return size
	}
	if small && q.short.Len() == 0 && scopes.allows(size, priority) {
		scopes.spend(size, priority)
		q.bypassed++
		h.mu.Unlock()
		return size
	}
	if w.ready == nil {
		w.ready = make(chan int, 1)
		w.stream = s
	}
	w.size, w.since = size, now
	q.push(w, small)
	h.armQueueLocked()
	h.mu.Unlock()
	select {
	case <-s.done:
		return 0
	case n := <-w.ready:
		return n
	}
}

// Coalesce arrivals: re-enqueuing a file chunk must not scan every other
// account under the hub lock. Only one timer runs, and only while needed.
func (h *Hub) armQueueLocked() {
	q := &h.bandwidth
	if q.armed || q.accounts.Len() == 0 {
		return
	}
	q.armed = true
	if q.timer == nil {
		q.timer = time.AfterFunc(queueTick, func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			q.armed = false
			h.dispatchLocked(time.Now())
		})
	} else {
		q.timer.Reset(queueTick)
	}
}

func (h *Hub) grant(w *allowance, n int, kind grantKind, now time.Time) {
	w.stream.quotas.spend(n, kind)
	w.demand.last = now
	if w.short != nil {
		w.stream.quotas.account.sparse.last = now
	}
	h.bandwidth.remove(w)
	h.metrics.throttle.observe(now.Sub(w.since))
	w.ready <- n
}

// Split one account's turn across directions before a rotation grows beyond
// two seconds. When only short writes are pending, finish more in one turn
// instead of spreading a burst of responses over several full rotations.
func (p policy) slices(accounts, directions int, onlyShort bool) (turn, piece int) {
	period := turnPeriod
	if onlyShort {
		period = burstPeriod / 2
	}
	divisor := int64(time.Second / period)
	turn, piece = math.MaxInt, math.MaxInt
	if p.NodeBps > 0 {
		// Cap the turn itself as well as its pieces: an active account
		// can otherwise reclaim each remainder before its peers run.
		turn = max(1, int(p.NodeBps/max(divisor, int64(accounts+1)/2)))
		piece = max(1, int(p.NodeBps/int64((accounts*directions+1)/2)))
	}
	if p.AccountBps > 0 {
		turn = min(turn, max(1, int(p.AccountBps/divisor)))
		piece = min(piece, max(1, int(p.AccountBps/int64((directions+1)/2))))
	}
	if p.SessionBps > 0 {
		piece = min(piece, max(1, int(p.SessionBps/divisor)))
	}
	return turn, min(piece, turn)
}

// Return false when the node is out of credit. Leave this account at the
// front; local limits, in contrast, must not block other accounts.
func (h *Hub) serveAccount(a *quota, accounts int, now time.Time) bool {
	q := &h.bandwidth
	p := h.policy
	p.AccountBps = a.rate(p)
	turn, piece := p.slices(accounts, a.waiting.Len(), q.short.Len() == q.deadlines.Len())
	if a.deficit > 0 {
		turn = min(turn, a.deficit)
	}
	budget := turn
	for e := a.waiting.Front(); e != nil && budget > 0; {
		w := e.Value.(*allowance)
		e = e.Next()
		scopes := w.stream.quotas
		scopes.prepare(now, h.policy)
		n := min(w.size, piece, budget)
		if !a.traffic.allows(n, regular) {
			break
		}
		blocked := false
		for _, session := range scopes.sessions {
			if !session.traffic.allows(n, regular) {
				blocked = true
				break
			}
		}
		if blocked {
			if now.Sub(w.since) >= maxQueueWait/2 {
				break
			}
			continue
		}
		if !h.node.traffic.allows(n, regular) {
			return false
		}
		h.grant(w, n, regular, now)
		budget -= n
		if turn != math.MaxInt {
			a.deficit, a.lastTurn = budget, now
		}
	}
	return true
}

func (h *Hub) dispatchLocked(now time.Time) {
	q := &h.bandwidth
	for e := q.deadlines.Front(); e != nil; e = q.deadlines.Front() {
		w := e.Value.(*allowance)
		if now.Sub(w.since) < maxQueueWait {
			break
		}
		q.remove(w)
		q.expired++
		w.ready <- 0
	}
	for e := q.short.Front(); e != nil; {
		w := e.Value.(*allowance)
		e = e.Next()
		scopes := w.stream.quotas
		scopes.prepare(now, h.policy)
		if scopes.allows(w.size, priority) {
			h.grant(w, w.size, priority, now)
			q.bypassed++
		}
	}
	accounts := q.accounts.Len()
	for range accounts {
		a := q.accounts.Front().Value.(*quota)
		if !h.serveAccount(a, accounts, now) {
			break
		}
		if a.turn != nil {
			q.accounts.MoveToBack(a.turn)
		}
	}
	h.armQueueLocked()
}
