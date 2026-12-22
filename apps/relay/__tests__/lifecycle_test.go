package tunnel_test

import (
	"bytes"
	"slices"
	"testing"
	"time"
)

func TestBandwidthIsSharedAcrossDirectionsAndTunnels(t *testing.T) {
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
			phone1, work1 := f.pair(f.control(hostA), hostA, clientA)
			phone2, work2 := f.pair(f.control(host), host, client)
			data := bytes.Repeat([]byte{42}, 300)
			started := time.Now()
			phone1.send(data)
			work2.send(data)
			work1.receive(data)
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
	f := relay(t, config)
	control := f.control(hostA)
	phone, work := f.pair(control, hostA, clientA)
	otherPhone, otherWork := f.pair(control, hostA, grant("client", "a", "phone-c", "one"))
	f.open(hostA, "", nil).status(409)
	phone.send([]byte("abc"))
	work.receive([]byte("abc"))
	otherWork.send([]byte("xyz123"))
	otherPhone.receive([]byte("xyz123"))
	config.Revoked = []string{clientA.SessionID}
	f.update(config)
	h := f.report()
	slices.Sort(h.Sessions)
	if !slices.Equal(h.Routes, []string{hostA.Route}) || h.Tunnels != 2 || h.BytesIn != "3" || h.BytesOut != "6" || h.Rejected != 1 || !slices.Equal(h.Sessions, []string{"desktop-a", "phone-a", "phone-c"}) {
		t.Fatal("wrong heartbeat counters or session set")
	}
	phone.closed()
	work.closed()
	f.open(clientA, "", nil).status(401)
	otherPhone.send([]byte("x"))
	otherWork.receive([]byte("x"))
	config.Revoked = []string{hostA.SessionID}
	f.update(config)
	h = f.report()
	if !slices.Equal(h.Routes, []string{hostA.Route}) || h.Tunnels != 1 || h.BytesIn != "4" || h.BytesOut != "6" || h.Rejected != 2 || len(h.Sessions) != 2 || slices.Contains(h.Sessions, clientA.SessionID) {
		t.Fatal("counters not cumulative or revoked session not removed")
	}
	otherPhone.closed()
	otherWork.closed()
	control.controlClosed()
	f.open(hostA, "", nil).status(401)
}

func TestReassignedRouteDoesNotRevokeOtherProfiles(t *testing.T) {
	t.Parallel()
	config := online()
	f := relay(t, config)
	first := f.control(hostA)
	other := grant("host", "b", hostA.SessionID, hostA.AccountID)
	second := f.control(other)
	config.RevokedRoutes = []string{hostA.Route}
	f.update(config)
	h := f.report()
	if len(h.Routes) != 2 || !slices.Contains(h.Routes, hostA.Route) || !slices.Contains(h.Routes, other.Route) {
		t.Fatal("missing control routes")
	}
	first.controlClosed()
	phone, work := f.pair(second, other, grant("client", "b", "phone-b", hostA.AccountID))
	phone.send([]byte("ok"))
	work.receive([]byte("ok"))
}

func (p peer) controlClosed() {
	p.t.Helper()
	for {
		b, err := p.input.ReadByte()
		if err != nil && !isTimeout(err) {
			return
		}
		if err != nil || b != 0 {
			p.t.Fatal("expected control shutdown")
		}
	}
}

func TestDrainThenDisable(t *testing.T) {
	t.Parallel()
	config := online()
	f := relay(t, config)
	control := f.control(hostA)
	phone, work := f.pair(control, hostA, clientA)
	pending := f.open(clientA, "", nil)
	id := control.request()
	config.State = "draining"
	f.update(config)
	pending.status(503)
	f.open(hostA, id, nil).status(503)
	f.open(clientA, "", nil).status(503)
	other := f.control(hostB)
	f.open(clientB, "", nil).status(503)
	phone.send([]byte("abc"))
	work.receive([]byte("abc"))
	config.State = "disabled"
	f.update(config)
	phone.closed()
	work.closed()
	control.controlClosed()
	other.controlClosed()
	f.open(hostA, "", nil).status(503)
}

func TestInitialPolicyRequiresRevocationList(t *testing.T) {
	t.Parallel()
	config := online()
	config.Revoked = nil
	f := relay(t, config)
	f.open(hostA, "", nil).status(503)
}

func TestHeartbeatDenialClosesTunnelsWithoutOutageGrace(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	control := f.control(hostA)
	phone, work := f.pair(control, hostA, clientA)
	f.update(policy{State: "denied"})
	f.report()
	deadline := time.Now().Add(2 * time.Second)
	for _, p := range []peer{phone, work, control} {
		p.SetReadDeadline(deadline)
		p.closed()
	}
	f.open(hostA, "", nil).status(503)
}

func TestFailClosedBeforeFirstPolicyAndAfterOutage(t *testing.T) {
	t.Parallel()
	config := online()
	config.State = "unavailable"
	f := relay(t, config)
	f.open(hostA, "", nil).status(503)
	f.update(online())
	f.report()
	// Delivery of the heartbeat on the mock server precedes applying its response.
	var control peer
	for deadline := time.Now().Add(time.Second); ; {
		control = f.open(hostA, "", nil)
		if _, err := control.input.Peek(12); err != nil {
			t.Fatal(err)
		}
		prefix, _ := control.input.Peek(12)
		if string(prefix) == "HTTP/1.1 101" {
			break
		}
		control.status(503)
		if time.Now().After(deadline) {
			t.Fatal("node did not recover")
		}
		time.Sleep(10 * time.Millisecond)
	}
	control.status(101)
	phone, work := f.pair(control, hostA, clientA)
	started := time.Now()
	f.update(config)
	f.report()
	phone.send([]byte("grace"))
	work.receive([]byte("grace"))
	control.receive([]byte{0})
	control.send([]byte{0})
	phone.closed()
	work.closed()
	control.closed()
	if elapsed := time.Since(started); elapsed < 13*time.Second || elapsed > 18*time.Second {
		t.Fatalf("unexpected outage grace: %s", elapsed)
	}
	f.open(hostA, "", nil).status(503)
}

func TestLeaseExpiry(t *testing.T) {
	for _, side := range []string{"control", "work", "client"} {
		t.Run(side, func(t *testing.T) {
			t.Parallel()
			f := relay(t, online())
			c, h, p := hostA, hostA, clientA
			expires := time.Now().Add(700 * time.Millisecond)
			switch side {
			case "control":
				c.ExpiresAt = expires
			case "work":
				h.ExpiresAt = expires
			case "client":
				p.ExpiresAt = expires
			}
			control := f.control(c)
			phone, work := f.pair(control, h, p)
			phone.closed()
			work.closed()
			if side == "control" {
				control.closed()
			} else {
				f.pair(control, hostA, clientA)
			}
		})
	}
}

func TestMissingPongClosesControlAndTunnel(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	control := f.open(hostA, "", nil)
	control.status(101)
	control.receive([]byte{0})
	phone, work := f.pair(control, hostA, clientA)
	control.closed()
	phone.closed()
	work.closed()
	f.control(hostA)
}

func TestWorkTimeoutDoesNotBlockNextRequest(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	control := f.control(hostA)
	phone := f.open(clientA, "", nil)
	id := control.request()
	phone.status(503)
	f.open(hostA, id, nil).status(401)
	f.pair(control, hostA, clientA)
}
