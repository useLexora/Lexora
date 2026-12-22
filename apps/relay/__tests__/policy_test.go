package tunnel_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"
)

func (f *fixture) health(from string) int {
	f.t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.RemoteAddr = from
	w := httptest.NewRecorder()
	f.hub.ServeHTTP(w, req)
	if w.Body.Len() != 0 {
		f.t.Fatal("unexpected health response body")
	}
	return w.Code
}

func (f *fixture) waitHealth(want int) {
	f.t.Helper()
	for deadline := time.Now().Add(time.Second); ; {
		got := f.health("127.0.0.1:1234")
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("health: got %d, want %d", got, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestLocalHealthRequiresValidPolicyNotAdmission(t *testing.T) {
	t.Parallel()
	for state, want := range map[string]int{"missing-generation": 503, "unavailable": 503, "denied": 503, "disabled": 200, "draining": 200, "online": 200} {
		t.Run(state, func(t *testing.T) {
			config := online()
			config.State = state
			f := relay(t, config)
			if f.health("127.0.0.1:1234") != want || f.health("[::1]:1234") != want || f.health("192.0.2.1:1234") != 404 {
				t.Fatal("unexpected local or remote health status")
			}
			if want == 503 || state == "disabled" {
				f.reject(hostA, 503)
			}
		})
	}
}

func TestInitialPolicyRequiresRevocationList(t *testing.T) {
	t.Parallel()
	config := online()
	config.Revoked = nil
	f := relay(t, config)
	f.reject(hostA, 503)
}

func TestResumedGenerationClosesPreviousLinksAndAcknowledges(t *testing.T) {
	t.Parallel()
	config := online()
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	idle := f.connect(grant("client", "a", "idle", "one"))
	finished, peer := idle.pair(host)
	finished.end()
	peer.eof()
	peer.end()
	finished.eof()
	alsoActive := f.connect(clientA)
	controlOnly := f.connect(hostB)
	config.DisconnectGeneration++
	f.update(config)
	before := f.report()
	slices.Sort(before.Sessions)
	if before.AppliedGeneration != 0 || before.PolicyAgeMs < 0 || before.PolicyAgeMs >= 15000 || before.Tunnels != 1 {
		t.Fatal("wrong generation or stream count before disconnect")
	}
	if !slices.Equal(before.Sessions, []string{"desktop-a", "desktop-b", "idle", "phone-a"}) || !slices.Equal(before.IdleSessions, []string{"idle"}) {
		t.Fatal("only link-only client sessions should be idle")
	}
	for _, l := range []link{host, client, idle, alsoActive, controlOnly} {
		l.closed()
	}
	phone.closed()
	desktop.closed()
	after := f.report()
	if after.AppliedGeneration != 1 || after.PolicyAgeMs < 0 || len(after.Routes) != 0 || after.Tunnels != 0 || len(after.Sessions) != 0 || len(after.IdleSessions) != 0 {
		t.Fatal("disconnect was not acknowledged with a clean snapshot")
	}
	host = f.connect(hostA)
	phone, desktop = f.connect(clientA).pair(host)
	phone.send([]byte("resumed"))
	desktop.receive([]byte("resumed"))
}

func TestShutdownDrainsActiveStreamsAndRefusesNewOnes(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	second, peer := client.pair(host)
	idle := f.connect(clientA)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	stopped := make(chan error, 1)
	go func() { stopped <- f.hub.Shutdown(ctx) }()
	f.waitHealth(503)
	f.reject(hostB, 503)
	f.reject(clientA, 503)
	client.refused(503)
	second.end()
	peer.eof()
	peer.end()
	second.eof()
	phone.end()
	desktop.eof()
	desktop.send([]byte("drain"))
	phone.receive([]byte("drain"))
	desktop.end()
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	phone.closed()
	idle.closed()
	client.closed()
	host.closed()
}

func TestShutdownDeadlineClosesHijackedSockets(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	phone.end()
	desktop.eof()
	ctx, cancel := context.WithTimeout(t.Context(), 0)
	defer cancel()
	if !errors.Is(f.hub.Shutdown(ctx), context.DeadlineExceeded) {
		t.Fatal("expected expired drain deadline")
	}
	host.closed()
	client.closed()
	phone.closed()
	desktop.closed()
}
