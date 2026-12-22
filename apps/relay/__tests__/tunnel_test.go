package tunnel_test

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/useLexora/Lexora/apps/relay/internal/tunnel"
)

type lease struct {
	Role, Route, SessionID, AccountID string
	ExpiresAt                         time.Time
}

func TestControlOriginRequiresTLSOutsideDocker(t *testing.T) {
	for _, origin := range []string{"http://api:3000", "http://cloud.example.org", "http://192.0.2.1"} {
		if _, err := tunnel.New(origin, strings.Repeat("a", 43), false); err == nil {
			t.Fatalf("unexpected cleartext origin: %s", origin)
		}
	}
	for _, origin := range []string{"http://api.example.org", "http://192.0.2.1", "http://api:3000/private"} {
		if _, err := tunnel.New(origin, strings.Repeat("a", 43), true); err == nil {
			t.Fatalf("unexpected Docker origin: %s", origin)
		}
	}
}

func grant(role, route, session, account string) lease {
	return lease{role, strings.Repeat(route, 64), session, account, time.Now().Add(time.Hour)}
}

var hostA = grant("host", "a", "desktop-a", "one")
var hostB = grant("host", "b", "desktop-b", "two")
var clientA = grant("client", "a", "phone-a", "one")
var clientB = grant("client", "b", "phone-b", "two")

type policy struct {
	DisconnectGeneration int32    `json:"disconnectGeneration"`
	State                string   `json:"state"`
	Revoked              []string `json:"revoked"`
	RevokedRoutes        []string `json:"revokedRoutes"`
	MaxTunnels           int      `json:"maxTunnels"`
	MaxAccountTunnels    int      `json:"maxAccountTunnels"`
	NodeBps              int      `json:"nodeBps"`
	AccountBps           int      `json:"accountBps"`
	SessionBps           int      `json:"sessionBps"`
}

func online() policy {
	return policy{State: "online", Revoked: []string{}, RevokedRoutes: []string{}, MaxTunnels: 128, MaxAccountTunnels: 64}
}

type heartbeat struct {
	AppliedGeneration int32    `json:"appliedGeneration"`
	PolicyAgeMs       int64    `json:"policyAgeMs"`
	PendingSessions   []string `json:"pendingSessions"`
	Version           string   `json:"version"`
	Routes            []string `json:"routes"`
	Tunnels           int      `json:"tunnels"`
	BytesIn           string   `json:"bytesIn"`
	BytesOut          string   `json:"bytesOut"`
	Rejected          int      `json:"rejected"`
	Sessions          []string `json:"sessions"`
}

type fixture struct {
	t       *testing.T
	addr    string
	hub     *tunnel.Hub
	mu      sync.Mutex
	next    int
	tickets map[string]lease
	policy  policy
	reports chan heartbeat
}

func relay(t *testing.T, config policy) *fixture {
	t.Helper()
	key := strings.Repeat("N", 43)
	f := &fixture{t: t, policy: config, tickets: make(map[string]lease), reports: make(chan heartbeat, 32)}
	cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != "POST" || req.Header.Get("Authorization") != "Bearer "+key || req.Header.Get("Content-Type") != "application/json" {
			w.WriteHeader(400)
			return
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		dec := json.NewDecoder(req.Body)
		dec.DisallowUnknownFields()
		switch req.URL.Path {
		case "/internal/relay/heartbeat":
			var h heartbeat
			if dec.Decode(&h) != nil || h.Version != "1" || h.Sessions == nil || h.PendingSessions == nil || h.Routes == nil || len(h.Routes) > 1024 || len(h.Sessions) > 4096 || len(h.PendingSessions) > 128 {
				w.WriteHeader(400)
				return
			}
			f.reports <- h
			switch f.policy.State {
			case "unavailable":
				w.WriteHeader(http.StatusServiceUnavailable)
			case "missing-generation":
				io.WriteString(w, `{"state":"online","revoked":[],"maxTunnels":32,"maxAccountTunnels":8,"nodeBps":0,"accountBps":0,"sessionBps":0}`)
			case "denied":
				w.WriteHeader(http.StatusForbidden)
			default:
				json.NewEncoder(w).Encode(f.policy)
			}
		case "/internal/relay/consume":
			var data struct{ Ticket string }
			if dec.Decode(&data) != nil || len(data.Ticket) != 43 {
				w.WriteHeader(400)
				return
			}
			l, exists := f.tickets[data.Ticket]
			delete(f.tickets, data.Ticket)
			if !exists {
				w.WriteHeader(401)
				return
			}
			if l.Role == "unavailable" || f.policy.State == "disabled" || (l.Role == "client" && f.policy.State == "draining") {
				w.WriteHeader(503)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"role": l.Role, "route": l.Route, "accountId": l.AccountID, "sessionId": l.SessionID, "expiresAt": l.ExpiresAt})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(cloud.Close)
	handler, err := tunnel.New(cloud.URL, key, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(handler.Close)
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	f.hub = handler
	f.addr = server.Listener.Addr().String()
	h := f.report()
	if h.AppliedGeneration != -1 || h.PolicyAgeMs != -1 || len(h.PendingSessions) != 0 || len(h.Routes) != 0 || h.Tunnels != 0 || h.BytesIn != "0" || h.BytesOut != "0" || h.Rejected != 0 || len(h.Sessions) != 0 {
		t.Fatal("unexpected startup counters")
	}
	return f
}

func (f *fixture) report() heartbeat {
	f.t.Helper()
	select {
	case h := <-f.reports:
		return h
	case <-time.After(7 * time.Second):
		f.t.Fatal("missing heartbeat")
		return heartbeat{}
	}
}

func (f *fixture) update(p policy) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.policy = p
}

func (f *fixture) issue(l lease) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.next++
	id := fmt.Sprintf("%043x", f.next)
	f.tickets[id] = l
	return id
}

type peer struct {
	net.Conn
	t     *testing.T
	input *bufio.Reader
}

func (f *fixture) dial(ticket, path, extra string, early []byte) peer {
	f.t.Helper()
	conn, err := net.DialTimeout("tcp", f.addr, time.Second)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(23 * time.Second))
	headers := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: relay.test\r\nAuthorization: Bearer %s\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v1\r\n%s\r\n", path, ticket, extra)
	p := peer{conn, f.t, bufio.NewReader(conn)}
	p.send(append([]byte(headers), early...))
	return p
}

func (f *fixture) open(l lease, id string, early []byte) peer {
	f.t.Helper()
	var extra string
	if id != "" {
		extra = "X-Lexora-Request: " + id + "\r\n"
	}
	return f.dial(f.issue(l), "/v1/tunnel", extra, early)
}

func (f *fixture) control(l lease) peer {
	f.t.Helper()
	p := f.open(l, "", nil)
	p.status(101)
	p.receive([]byte{0})
	p.send([]byte{0})
	return p
}

func (f *fixture) pair(c peer, host, client lease) (peer, peer) {
	f.t.Helper()
	phone := f.open(client, "", nil)
	work := f.open(host, c.request(), nil)
	work.status(101)
	phone.status(101)
	return phone, work
}

func (p peer) status(status int) {
	p.t.Helper()
	res, err := http.ReadResponse(p.input, nil)
	if err != nil {
		p.t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != status {
		p.t.Fatalf("got status %d, want %d", res.StatusCode, status)
	}
	if status == 101 && (res.Proto != "HTTP/1.1" || res.Header.Get("Upgrade") != "lexora-relay-v1" || res.Header.Get("Connection") != "Upgrade") {
		p.t.Fatal("wrong upgrade response")
	}
}

func (p peer) request() string {
	p.t.Helper()
	for {
		kind, err := p.input.ReadByte()
		if err != nil {
			p.t.Fatal(err)
		}
		if kind == 0 {
			p.send([]byte{0})
			continue
		}
		var id [16]byte
		if _, err := io.ReadFull(p.input, id[:]); kind != 1 || err != nil {
			p.t.Fatal("invalid work request")
		}
		return hex.EncodeToString(id[:])
	}
}

func (p peer) send(data []byte) {
	p.t.Helper()
	if _, err := p.Write(data); err != nil {
		p.t.Fatal(err)
	}
}

func (p peer) receive(expected []byte) {
	p.t.Helper()
	data := make([]byte, len(expected))
	if _, err := io.ReadFull(p.input, data); err != nil {
		p.t.Fatal(err)
	}
	if !bytes.Equal(data, expected) {
		p.t.Fatalf("invalid %d-byte payload", len(data))
	}
}

func (p peer) closed() {
	p.t.Helper()
	if _, err := p.input.ReadByte(); err == nil || isTimeout(err) {
		p.t.Fatalf("peer did not disconnect: %v", err)
	}
}

func isTimeout(err error) bool {
	e, ok := err.(net.Error)
	return ok && e.Timeout()
}

func TestTunnelIsolation(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	ticket := f.issue(hostA)
	f.dial(ticket, "/v1/tunnel?target=example.org", "", nil).status(400)
	f.dial(ticket, "/v1/tunnel", "Origin: https://example.org\r\n", nil).status(400)
	f.dial(ticket, "/v1/tunnel", "X-Lexora-Request: malformed\r\n", nil).status(400)
	f.open(lease{Role: "unavailable"}, "", nil).status(503)
	f.open(clientA, "", nil).status(503)
	other := f.control(hostB)
	control := f.dial(ticket, "/v1/tunnel", "", nil)
	control.status(101)
	f.dial(ticket, "/v1/tunnel", "", nil).status(401)
	f.open(hostA, "", nil).status(409)
	f.open(grant("client", "a", "other", "two"), "", nil).status(503)
	first := []byte{22, 3, 1, 0, 3, 1, 2, 3}
	second := []byte{22, 3, 1, 0, 1, 42}
	phone1 := f.open(clientA, "", first)
	id1 := control.request()
	phone2 := f.open(clientA, "", second)
	id2 := control.request()
	if id1 == id2 {
		t.Fatal("repeated work request ID")
	}
	for _, wrong := range []lease{clientA, hostB, grant("host", "a", "other", "one"), grant("host", "a", "desktop-a", "two"), grant("host", "b", "desktop-a", "one")} {
		f.open(wrong, id1, nil).status(401)
	}
	work2 := f.open(hostA, id2, nil)
	work2.status(101)
	phone2.status(101)
	work2.receive(second)
	work1 := f.open(hostA, id1, second)
	work1.status(101)
	phone1.status(101)
	work1.receive(first)
	phone1.receive(second)
	f.open(hostA, id1, nil).status(401)
	data := bytes.Repeat([]byte{0, 1, 0xff, 30}, 16384)
	work1.send(data)
	phone1.receive(data)
	pending := f.open(clientA, "", nil)
	control.request()
	control.Close()
	pending.status(503)
	for _, p := range []peer{phone1, work1, phone2, work2} {
		p.closed()
	}
	phone, work := f.pair(other, hostB, clientB)
	phone.send(first)
	work.receive(first)
}

func TestPendingDoesNotReserveDataCapacity(t *testing.T) {
	t.Parallel()
	config := online()
	config.MaxTunnels = 1
	f := relay(t, config)
	c := f.control(hostA)
	var waiting []peer
	var id string
	for range 8 {
		waiting = append(waiting, f.open(clientA, "", nil))
		id = c.request()
	}
	f.open(clientA, "", nil).status(429)
	b := f.control(hostB)
	phone, work := f.pair(b, hostB, clientB)
	f.open(clientB, "", nil).status(503)
	f.open(hostA, id, nil).status(503)
	waiting[7].status(503)
	f.control(grant("host", "c", "desktop-c", "three"))
	phone.Close()
	work.closed()
	c.Close()
	for _, p := range waiting[:7] {
		p.status(503)
	}
	f.pair(b, hostB, clientB)
}

func TestPendingClientDisconnectReleasesAdmission(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	control := f.control(hostA)
	for range 8 {
		p := f.open(clientA, "", nil)
		control.request()
		p.Close()
	}
	control.SetReadDeadline(time.Now().Add(2 * time.Second))
	f.pair(control, hostA, clientA)
}

func TestAccountAndSessionCapacity(t *testing.T) {
	t.Parallel()
	t.Run("account across desktops", func(t *testing.T) {
		config := online()
		config.MaxAccountTunnels = 1
		f := relay(t, config)
		f.pair(f.control(hostA), hostA, clientA)
		f.control(grant("host", "c", "desktop-c", "one"))
		f.open(grant("client", "c", "phone-c", "one"), "", nil).status(429)
		f.pair(f.control(hostB), hostB, clientB)
	})
	t.Run("session across routes", func(t *testing.T) {
		f := relay(t, online())
		a := f.control(hostA)
		for range 24 {
			f.pair(a, hostA, clientA)
		}
		f.open(grant("client", "a", "phone-c", "one"), "", nil).status(429)
		hostC := grant("host", "c", "desktop-c", "one")
		c := f.control(hostC)
		f.open(grant("client", "c", "phone-a", "one"), "", nil).status(429)
		f.pair(c, hostC, grant("client", "c", "phone-c", "one"))
	})
}
