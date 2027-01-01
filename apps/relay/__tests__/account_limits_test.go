package tunnel_test

import (
	"bytes"
	"os"
	"testing"
	"time"
)

func withLimits(revision int32, bps int64, tunnels int) policy {
	p := online()
	p.AccountLimits[hostA.AccountID] = accountLimits{Revision: revision, Bps: bps, Tunnels: tunnels}
	return p
}

func TestAccountLimitsDrainAndIgnoreOldGrants(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	host, phone := f.connect(hostA), f.connect(clientA)
	idle := f.connect(grant("client", "a", "idle", "one"))
	first, d1 := phone.pair(host)
	second, d2 := phone.pair(host)
	other, client := f.connect(hostB), f.connect(clientB)
	f.update(withLimits(2, 0, 1))
	f.report()
	after := f.report()
	if len(after.Sessions) != 5 || after.Tunnels != 2 || after.AppliedGeneration != 0 {
		t.Fatal("account update must not close links or advance disconnect generation")
	}
	for i, id := range after.Sessions {
		want := int32(2)
		if id == hostB.SessionID || id == clientB.SessionID {
			want = 0
		}
		if after.LimitRevisions[i] != want {
			t.Fatalf("wrong revision for %s", id)
		}
	}
	// Both a late consume and a late policy must leave the stricter revision intact.
	f.update(withLimits(1, 0, 20))
	f.reject(clientA, 429)
	idle.refused(429)
	first.send([]byte("one"))
	d1.receive([]byte("one"))
	d2.send([]byte("two"))
	second.receive([]byte("two"))
	client.pair(other)
	client.pair(other)
	first.end()
	d1.eof()
	d1.end()
	first.eof()
	f.report()
	phone.refused(429)
	second.end()
	d2.eof()
	d2.end()
	second.eof()
	idle.pair(host)
	f.update(withLimits(3, 0, 2))
	f.connect(clientA).pair(host)
	phone.refused(429)
}

func TestAccountRateAppliesToOpenStreamsAndReleasesQueue(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	host, phone := f.connect(hostA), f.connect(clientA)
	p, d := phone.pair(host)
	p2, d2 := phone.pair(host)
	d.send([]byte("before"))
	p.receive([]byte("before"))
	f.update(withLimits(1, 1, 0))
	f.report()
	f.report()
	d.send([]byte("a"))
	p.receive([]byte("a"))
	payload := bytes.Repeat([]byte{3}, 2048)
	p2.send(payload)
	d2.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	if n, err := d2.Read(make([]byte, 1)); n != 0 || !os.IsTimeout(err) {
		t.Fatalf("the account must share its rate across streams and directions: %d, %v", n, err)
	}
	other := f.connect(hostB)
	independent, back := f.connect(clientB).pair(other)
	back.send(payload)
	independent.receive(payload)
	f.update(withLimits(2, 0, 0))
	f.report()
	d2.receive(payload)
}

func TestNodeCapWinsAndMalformedAccountLimitsAreRejected(t *testing.T) {
	t.Parallel()
	p := withLimits(1, 0, 20)
	p.MaxAccountTunnels = 1
	f := relay(t, p)
	host, client := f.connect(hostA), f.connect(clientA)
	client.pair(host)
	client.refused(429)
	f.update(withLimits(2, -1, 0))
	f.reject(clientA, 503)
	p = online()
	p.AccountLimits = nil
	bad := relay(t, p)
	bad.reject(hostA, 503)
}
