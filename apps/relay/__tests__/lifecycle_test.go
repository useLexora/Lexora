package tunnel_test

import (
	"bytes"
	"net"
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

func TestBandwidthIsSharedAcrossDirectionsAndStreams(t *testing.T) {
	for _, scope := range []string{"node", "account", "session"} {
		t.Run(scope, func(t *testing.T) {
			t.Parallel()
			config := online()
			host, client := hostB, clientB
			switch scope {
			case "node":
				config.NodeBps = 1000
			case "account":
				config.AccountBps = 1000
				host.AccountID, client.AccountID = "one", "one"
			case "session":
				config.SessionBps = 1000
				host.AccountID, client.AccountID = "one", "one"
				client.SessionID = clientA.SessionID
			}
			f := relay(t, config)
			first, second := f.connect(hostA), f.connect(host)
			phone1, desktop1 := f.connect(clientA).pair(first)
			phone2, desktop2 := f.connect(client).pair(second)
			data := bytes.Repeat([]byte{42}, 300)
			started := time.Now()
			phone1.send(data)
			desktop2.send(data)
			desktop1.receive(data)
			phone2.receive(data)
			if elapsed := time.Since(started); elapsed < 500*time.Millisecond || elapsed > 3*time.Second {
				t.Fatalf("unexpected shared rate, elapsed %s", elapsed)
			}
		})
	}
}

func TestHeartbeatAccountingAndRevocation(t *testing.T) {
	t.Parallel()
	config := online()
	config.MaxTunnels = 3
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	phone1, desktop1 := client.pair(host)
	phone2, desktop2 := client.pair(host)
	other := f.connect(grant("client", "a", "phone-c", "one"))
	idle := f.connect(grant("client", "a", "idle", "one"))
	otherPhone, otherDesktop := other.pair(host)
	client.refused(503)
	f.reject(hostA, 409)
	phone1.send([]byte("abc"))
	desktop1.receive([]byte("abc"))
	desktop1.end()
	phone1.eof()
	otherDesktop.send([]byte("xyz123"))
	otherPhone.receive([]byte("xyz123"))
	config.Revoked = []string{clientA.SessionID, "idle"}
	f.update(config)
	h := f.report()
	slices.Sort(h.Sessions)
	if !slices.Equal(h.Routes, []string{hostA.Route}) || h.Tunnels != 3 || h.BytesIn != "3" || h.BytesOut != "6" || h.Rejected != 2 {
		t.Fatalf("wrong heartbeat counters: streams=%d in=%s out=%s rejected=%d", h.Tunnels, h.BytesIn, h.BytesOut, h.Rejected)
	}
	if !slices.Equal(h.Sessions, []string{"desktop-a", "idle", "phone-a", "phone-c"}) || !slices.Equal(h.IdleSessions, []string{"idle"}) {
		t.Fatal("wrong active or idle session set")
	}
	client.closed()
	idle.closed()
	desktop1.resetWithin(ioTimeout)
	for _, s := range []stream{phone2, desktop2} {
		s.closed()
	}
	f.reject(clientA, 401)
	otherPhone.send([]byte("x"))
	otherDesktop.receive([]byte("x"))
	config.Revoked = []string{hostA.SessionID}
	f.update(config)
	h = f.report()
	slices.Sort(h.Sessions)
	if !slices.Equal(h.Routes, []string{hostA.Route}) || h.Tunnels != 1 || h.BytesIn != "4" || h.BytesOut != "6" || h.Rejected != 3 || !slices.Equal(h.Sessions, []string{"desktop-a", "phone-c"}) || len(h.IdleSessions) != 0 {
		t.Fatal("counters not cumulative or revoked sessions not removed")
	}
	host.closed()
	other.closed()
	otherPhone.closed()
	otherDesktop.closed()
	f.reject(hostA, 401)
}

func TestLateRouteRevocationDoesNotDropReplacementHost(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	first, oldClient := f.connect(hostA), f.connect(clientA)
	witness := f.connect(hostB)
	release := make(chan struct{})
	f.mu.Lock()
	f.holdReply = release
	f.policy.RevokedRoutes = []string{hostA.Route, hostB.Route}
	f.mu.Unlock()
	if h := f.report(); len(h.Routes) != 2 {
		t.Fatal("missing original routes")
	}
	first.Close()
	oldClient.closed()
	second := f.connect(grant("host", "a", "replacement", hostA.AccountID))
	client := f.connect(clientA)
	phone, desktop := client.pair(second)
	f.update(online())
	close(release)
	witness.closed() // The old snapshot has now been applied.
	phone.send([]byte("replacement"))
	desktop.receive([]byte("replacement"))
}

func TestReassignedRouteDoesNotRevokeOtherProfiles(t *testing.T) {
	t.Parallel()
	config := online()
	f := relay(t, config)
	first, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(first)
	other := grant("host", "b", hostA.SessionID, hostA.AccountID)
	second := f.connect(other)
	otherClient := f.connect(grant("client", "b", clientA.SessionID, hostA.AccountID))
	otherPhone, otherDesktop := otherClient.pair(second)
	config.RevokedRoutes = []string{hostA.Route}
	f.update(config)
	h := f.report()
	if len(h.Routes) != 2 || !slices.Contains(h.Routes, hostA.Route) || !slices.Contains(h.Routes, other.Route) {
		t.Fatal("missing control routes")
	}
	first.closed()
	client.closed()
	phone.closed()
	desktop.closed()
	otherPhone.send([]byte("ok"))
	otherDesktop.receive([]byte("ok"))
	otherClient.pair(second)
}

func TestDrainThenDisable(t *testing.T) {
	t.Parallel()
	config := online()
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	idle := f.connect(grant("client", "a", "idle", "one"))
	config.State = "draining"
	config.Revoked = []string{"idle"}
	f.update(config)
	f.report()
	idle.closed()
	f.reject(clientA, 503)
	client.refused(503)
	other := f.connect(hostB)
	f.reject(clientB, 503)
	phone.send([]byte("abc"))
	desktop.receive([]byte("abc"))
	config.State = "disabled"
	f.update(config)
	f.report()
	for _, l := range []link{host, client, other} {
		l.closed()
	}
	phone.closed()
	desktop.closed()
	f.reject(hostA, 503)
}

func TestHeartbeatDenialClosesLinksWithoutOutageGrace(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	f.update(policy{State: "denied"})
	f.report()
	host.closed()
	client.closed()
	phone.closed()
	desktop.closed()
	f.reject(hostA, 503)
}

func TestFailClosedBeforeFirstPolicyAndAfterOutage(t *testing.T) {
	t.Parallel()
	config := online()
	config.State = "unavailable"
	f := relay(t, config)
	f.reject(hostA, 503)
	f.update(online())
	f.report()
	f.waitHealth(200)
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	started := time.Now()
	f.update(config)
	f.report()
	phone.send([]byte("grace"))
	desktop.receive([]byte("grace"))
	select {
	case <-host.CloseChan():
		if elapsed := time.Since(started); elapsed < 13*time.Second {
			t.Fatalf("unexpected outage grace: %s", elapsed)
		}
	case <-time.After(time.Until(started.Add(18 * time.Second))):
		t.Fatal("host survived stale policy")
	}
	client.closed()
	phone.closed()
	desktop.closed()
	f.reject(hostA, 503)
}

func TestLeaseExpiry(t *testing.T) {
	for _, side := range []string{"host", "client"} {
		t.Run(side, func(t *testing.T) {
			t.Parallel()
			f := relay(t, online())
			h, c := hostA, clientA
			expires := time.Now().Add(time.Second)
			if side == "host" {
				h.ExpiresAt = expires
			} else {
				c.ExpiresAt = expires
			}
			host, client := f.connect(h), f.connect(c)
			phone, desktop := client.pair(host)
			client.closed()
			if time.Now().Before(expires) {
				t.Fatal("link closed before lease expiry")
			}
			phone.closed()
			desktop.closed()
			if side == "host" {
				host.closed()
				host = f.connect(hostA)
			}
			f.connect(clientA).pair(host)
		})
	}
}

type silentConn struct {
	net.Conn
	silent atomic.Bool
}

func (c *silentConn) Write(p []byte) (int, error) {
	if c.silent.Load() {
		return len(p), nil
	}
	return c.Conn.Write(p)
}

func TestMissingPongClosesOnlyUnresponsiveHost(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	conn := &silentConn{Conn: f.dial(request(f.issue(hostA)), 101)}
	host := f.mux(conn, "host")
	client := f.connect(clientA)
	phone, desktop := client.pair(host)
	desktop.send([]byte("ready"))
	phone.receive([]byte("ready"))
	other := f.connect(hostB)
	otherPhone, otherDesktop := f.connect(clientB).pair(other)
	started := time.Now()
	conn.silent.Store(true)
	select {
	case <-host.CloseChan():
		if elapsed := time.Since(started); elapsed < 17*time.Second {
			t.Fatalf("host closed early: %s", elapsed)
		}
	case <-time.After(24 * time.Second):
		t.Fatal("unresponsive host still connected")
	}
	client.closed()
	phone.closed()
	desktop.closed()
	otherPhone.send([]byte("renewed"))
	otherDesktop.receive([]byte("renewed"))
	f.connect(hostA)
}
