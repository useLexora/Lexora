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

func (f *fixture) health(from string, want int) {
	f.t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.RemoteAddr = from
	w := httptest.NewRecorder()
	f.hub.ServeHTTP(w, req)
	if w.Code != want || w.Body.Len() != 0 {
		f.t.Fatalf("health: got %d, want %d with no body", w.Code, want)
	}
}

func TestLocalHealthRequiresValidPolicyNotAdmission(t *testing.T) {
	t.Parallel()
	for state, want := range map[string]int{"missing-generation": 503, "unavailable": 503, "denied": 503, "disabled": 200, "draining": 200, "online": 200} {
		t.Run(state, func(t *testing.T) {
			config := online()
			config.State = state
			f := relay(t, config)
			f.health("127.0.0.1:1234", want)
			f.health("[::1]:1234", want)
			f.health("192.0.2.1:1234", 404)
			if want == 503 || state == "disabled" {
				f.open(hostA, "", nil).status(503)
			}
		})
	}
}

func TestResumedGenerationClosesPreviousStreamsAndAcknowledges(t *testing.T) {
	t.Parallel()
	config := online()
	f := relay(t, config)
	control := f.control(hostA)
	phone, work := f.pair(control, hostA, clientA)
	waiting := grant("client", "a", "waiting", "one")
	pending := f.open(waiting, "", nil)
	control.request()
	alsoActive := f.open(clientA, "", nil)
	control.request()
	// Cloud has already returned to online by the next heartbeat.
	config.DisconnectGeneration++
	f.update(config)
	before := f.report()
	if before.AppliedGeneration != 0 || before.PolicyAgeMs < 0 || before.PolicyAgeMs >= 15000 || !slices.Contains(before.Sessions, waiting.SessionID) || !slices.Equal(before.PendingSessions, []string{waiting.SessionID}) {
		t.Fatal("expected only the waiting-only session to be marked pending, still tracked for revocation")
	}
	pending.status(503)
	alsoActive.status(503)
	phone.closed()
	work.closed()
	control.controlClosed()
	after := f.report()
	if after.AppliedGeneration != 1 || after.PolicyAgeMs < 0 || len(after.Routes) != 0 || after.Tunnels != 0 || len(after.Sessions) != 0 || len(after.PendingSessions) != 0 {
		t.Fatal("disconnect was not acknowledged with a clean snapshot")
	}
	phone, work = f.pair(f.control(hostA), hostA, clientA)
	phone.send([]byte("resumed"))
	work.receive([]byte("resumed"))
}

func TestShutdownDrainsActiveStreamAndRefusesNewWork(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	control := f.control(hostA)
	phone, work := f.pair(control, hostA, clientA)
	waiting := f.open(clientA, "", nil)
	control.request()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	stopped := make(chan error, 1)
	go func() { stopped <- f.hub.Shutdown(ctx) }()
	waiting.status(503)
	f.health("127.0.0.1:1234", 503)
	f.open(hostB, "", nil).status(503)
	f.open(clientA, "", nil).status(503)
	work.send([]byte("drain"))
	phone.receive([]byte("drain"))
	phone.Close()
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	work.closed()
	control.controlClosed()
}

func TestShutdownDeadlineClosesHijackedSockets(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	control := f.control(hostA)
	phone, work := f.pair(control, hostA, clientA)
	ctx, cancel := context.WithTimeout(t.Context(), 0)
	defer cancel()
	if !errors.Is(f.hub.Shutdown(ctx), context.DeadlineExceeded) {
		t.Fatal("expected expired drain deadline")
	}
	control.controlClosed()
	phone.closed()
	work.closed()
}
