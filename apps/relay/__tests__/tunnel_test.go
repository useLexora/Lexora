package tunnel_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/libp2p/go-yamux/v5"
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

type accountLimits struct {
	Revision int32 `json:"revision"`
	Bps      int64 `json:"bps"`
	Tunnels  int   `json:"tunnels"`
}

type policy struct {
	DisconnectGeneration int32                    `json:"disconnectGeneration"`
	State                string                   `json:"state"`
	Revoked              []string                 `json:"revoked"`
	RevokedRoutes        []string                 `json:"revokedRoutes"`
	MaxTunnels           int                      `json:"maxTunnels"`
	MaxAccountTunnels    int                      `json:"maxAccountTunnels"`
	NodeBps              int                      `json:"nodeBps"`
	AccountBps           int                      `json:"accountBps"`
	SessionBps           int                      `json:"sessionBps"`
	AccountLimits        map[string]accountLimits `json:"accountLimits"`
}

func online() policy {
	return policy{State: "online", Revoked: []string{}, RevokedRoutes: []string{}, MaxTunnels: 128, MaxAccountTunnels: 64, AccountLimits: map[string]accountLimits{}}
}

type heartbeat struct {
	AppliedGeneration int32    `json:"appliedGeneration"`
	PolicyAgeMs       int64    `json:"policyAgeMs"`
	IdleSessions      []string `json:"idleSessions"`
	Version           string   `json:"version"`
	Routes            []string `json:"routes"`
	Tunnels           int      `json:"tunnels"`
	BytesIn           string   `json:"bytesIn"`
	BytesOut          string   `json:"bytesOut"`
	Rejected          int      `json:"rejected"`
	Sessions          []string `json:"sessions"`
	LimitRevisions    []int32  `json:"limitRevisions"`
}

type fixture struct {
	t         *testing.T
	addr      string
	hub       *tunnel.Hub
	mu        sync.Mutex
	next      int
	tickets   map[string]lease
	policy    policy
	reports   chan heartbeat
	holdReply <-chan struct{}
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
		dec := json.NewDecoder(req.Body)
		dec.DisallowUnknownFields()
		switch req.URL.Path {
		case "/internal/relay/heartbeat":
			var h heartbeat
			if dec.Decode(&h) != nil || h.Version != "2" || h.Sessions == nil || h.LimitRevisions == nil || len(h.LimitRevisions) != len(h.Sessions) || h.IdleSessions == nil || h.Routes == nil || len(h.Routes) > 1024 || len(h.Sessions) > 4096 || len(h.IdleSessions) > 1024 {
				t.Error("invalid relay heartbeat")
				w.WriteHeader(400)
				return
			}
			f.mu.Lock()
			policy, hold := f.policy, f.holdReply
			f.mu.Unlock()
			f.reports <- h
			if hold != nil {
				select {
				case <-hold:
				case <-req.Context().Done():
					return
				}
			}
			switch policy.State {
			case "unavailable":
				w.WriteHeader(http.StatusServiceUnavailable)
			case "missing-generation":
				io.WriteString(w, `{"state":"online","revoked":[],"revokedRoutes":[],"accountLimits":{},"maxTunnels":32,"maxAccountTunnels":8,"nodeBps":0,"accountBps":0,"sessionBps":0}`)
			case "denied":
				w.WriteHeader(http.StatusForbidden)
			default:
				json.NewEncoder(w).Encode(policy)
			}
		case "/internal/relay/consume":
			var data struct{ Ticket string }
			if dec.Decode(&data) != nil || len(data.Ticket) != 43 {
				w.WriteHeader(400)
				return
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			l, exists := f.tickets[data.Ticket]
			delete(f.tickets, data.Ticket)
			if !exists {
				w.WriteHeader(401)
				return
			}
			if l.Role == "unavailable" {
				w.WriteHeader(503)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"role": l.Role, "route": l.Route, "accountId": l.AccountID, "sessionId": l.SessionID, "expiresAt": l.ExpiresAt, "limits": f.policy.AccountLimits[l.AccountID]})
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
	if h.AppliedGeneration != -1 || h.PolicyAgeMs != -1 || len(h.IdleSessions) != 0 || len(h.Routes) != 0 || h.Tunnels != 0 || h.BytesIn != "0" || h.BytesOut != "0" || h.Rejected != 0 || len(h.Sessions) != 0 {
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

const ioTimeout = 3 * time.Second

type bufferedConn struct {
	net.Conn
	input *bufio.Reader
}

func (c bufferedConn) Read(p []byte) (int, error) { return c.input.Read(p) }

func request(ticket string) string {
	return "GET /v2/tunnel HTTP/1.1\r\nHost: relay.test\r\nAuthorization: Bearer " + ticket + "\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v2\r\n\r\n"
}

func (f *fixture) dial(req string, want int) net.Conn {
	f.t.Helper()
	conn, err := net.DialTimeout("tcp", f.addr, ioTimeout)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(ioTimeout))
	if _, err := io.WriteString(conn, req); err != nil {
		f.t.Fatal(err)
	}
	input := bufio.NewReader(conn)
	res, err := http.ReadResponse(input, nil)
	if err != nil {
		f.t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != want {
		f.t.Fatalf("got status %d, want %d", res.StatusCode, want)
	}
	if want != 101 {
		conn.Close()
		return nil
	}
	if res.Proto != "HTTP/1.1" || res.Header.Get("Upgrade") != "lexora-relay-v2" || res.Header.Get("Connection") != "Upgrade" {
		f.t.Fatal("wrong upgrade response")
	}
	conn.SetDeadline(time.Time{})
	return bufferedConn{conn, input}
}

func (f *fixture) reject(l lease, status int) {
	f.t.Helper()
	f.dial(request(f.issue(l)), status)
}

type link struct {
	*yamux.Session
	t *testing.T
}

func (f *fixture) mux(conn net.Conn, role string) link {
	f.t.Helper()
	start := yamux.Client
	if role == "host" {
		start = yamux.Server
	}
	config := yamux.DefaultConfig()
	config.ReadBufSize = 0
	config.LogOutput = io.Discard
	session, err := start(conn, config, nil)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { session.Close() })
	if role == "host" {
		if _, err := session.Ping(); err != nil {
			f.t.Fatal(err)
		}
	}
	return link{session, f.t}
}

func (f *fixture) connect(l lease) link {
	f.t.Helper()
	return f.mux(f.dial(request(f.issue(l)), 101), l.Role)
}

func (l link) closed() {
	l.t.Helper()
	select {
	case <-l.CloseChan():
	case <-time.After(ioTimeout):
		l.t.Fatal("link did not disconnect")
	}
}

type stream struct {
	*yamux.Stream
	t *testing.T
}

func (l link) open() stream {
	l.t.Helper()
	ctx, cancel := context.WithTimeout(l.t.Context(), ioTimeout)
	defer cancel()
	s, err := l.OpenStream(ctx)
	if err != nil {
		l.t.Fatal(err)
	}
	return stream{s, l.t}
}

func (l link) pair(host link) (stream, stream) {
	l.t.Helper()
	return l.open(), host.accept()
}

func (host link) accept() stream {
	host.t.Helper()
	timer := time.AfterFunc(ioTimeout, func() { host.Close() })
	defer timer.Stop()
	desktop, err := host.AcceptStream()
	if err != nil {
		host.t.Fatalf("host did not accept stream: %v", err)
	}
	return stream{desktop, host.t}
}

func (l link) refused(code uint32) {
	l.t.Helper()
	s := l.open()
	s.SetReadDeadline(time.Now().Add(ioTimeout))
	_, err := s.Read(make([]byte, 1))
	if !errors.Is(err, &yamux.StreamError{Remote: true, ErrorCode: code}) {
		l.t.Fatalf("expected remote stream reset %d, got %v", code, err)
	}
}

func (s stream) send(data []byte) {
	s.t.Helper()
	s.SetWriteDeadline(time.Now().Add(ioTimeout))
	if _, err := s.Write(data); err != nil {
		s.t.Fatal(err)
	}
}

func (s stream) receive(expected []byte) {
	s.t.Helper()
	s.SetReadDeadline(time.Now().Add(ioTimeout))
	data := make([]byte, len(expected))
	if _, err := io.ReadFull(s, data); err != nil {
		s.t.Fatal(err)
	}
	if !bytes.Equal(data, expected) {
		s.t.Fatalf("invalid %d-byte payload", len(data))
	}
}

func (s stream) closed() {
	s.t.Helper()
	s.SetReadDeadline(time.Now().Add(ioTimeout))
	_, err := s.Read(make([]byte, 1))
	if !errors.Is(err, io.EOF) && !errors.Is(err, yamux.ErrStreamReset) {
		s.t.Fatalf("stream did not disconnect: %v", err)
	}
}

func TestTunnelAdmission(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	req := request(f.issue(hostA))
	for _, change := range [][2]string{
		{"GET ", "POST "}, {"HTTP/1.1", "HTTP/1.0"}, {"/v2/tunnel", "/v2/tunnel?target=example.org"},
		{"/v2/tunnel", "/v2/other"}, {"lexora-relay-v2", "websocket"}, {"Connection: Upgrade", "Connection: close"},
		{"Bearer ", "Basic "}, {"Authorization: ", "Authorization: duplicate\r\nAuthorization: "},
		{"Host: ", "Origin: https://example.org\r\nHost: "}, {"Host: ", "X-Lexora-Request: " + strings.Repeat("a", 32) + "\r\nHost: "},
	} {
		f.dial(strings.Replace(req, change[0], change[1], 1), 400)
	}
	f.dial(request("short"), 400)
	f.dial(request(strings.Repeat("x", 43)), 401)
	f.reject(lease{Role: "unavailable"}, 503)
	f.reject(clientA, 503)
	expired := hostA
	expired.ExpiresAt = time.Now().Add(-time.Second)
	f.reject(expired, 401)
	f.reject(grant("unknown", "a", "other", "one"), 401)
	f.reject(grant("host", "z", "other", "one"), 401)
	host := f.mux(f.dial(req, 101), "host")
	host.refused(0) // Only clients may initiate streams.
	f.dial(req, 401)
	f.reject(hostA, 409)
	f.reject(grant("client", "a", "other", "two"), 503)
	f.reject(grant("client", "b", "other", "one"), 503)
	f.connect(hostB)
	f.reject(grant("client", "b", hostA.SessionID, "two"), 401)
}

func TestTunnelIsolation(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	host := f.connect(hostA)
	otherHost := f.connect(hostB)
	otherClient := f.connect(clientB)
	req := request(f.issue(clientA))
	client := f.mux(f.dial(req, 101), "client")
	f.dial(req, 401)
	phone1, desktop1 := client.pair(host)
	phone2, desktop2 := client.pair(host)
	first := []byte{22, 3, 1, 0, 3, 1, 2, 3}
	second := []byte{22, 3, 1, 0, 1, 42}
	phone1.send(first)
	phone2.send(second)
	desktop2.receive(second)
	desktop1.receive(first)
	data := bytes.Repeat([]byte{0, 1, 0xff, 30}, 16384)
	desktop1.send(data)
	desktop2.send(first)
	phone2.receive(first)
	phone1.receive(data)
	phone1.Close()
	desktop1.eof()
	desktop1.end()
	phone2.send(second)
	desktop2.receive(second)

	sibling := f.connect(clientA)
	phone3, desktop3 := sibling.pair(host)
	desktop3.end()
	phone3.eof()
	sibling.Close()
	desktop3.resetWithin(ioTimeout)
	desktop2.send(first)
	phone2.receive(first)
	phone4, desktop4 := client.pair(host)
	idle := f.connect(clientA)
	host.Close()
	client.closed()
	idle.closed()
	for _, s := range []stream{phone2, desktop2, phone4, desktop4} {
		s.closed()
	}
	phone, desktop := otherClient.pair(otherHost)
	phone.send(first)
	desktop.receive(first)
}

func TestBackpressureAndResetStayOnOneStream(t *testing.T) {
	t.Parallel()
	config := online()
	config.MaxTunnels = 2
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	writer, stalled := client.pair(host)
	phone, desktop := client.pair(host)
	writer.SetWriteDeadline(time.Now().Add(300 * time.Millisecond))
	block := make([]byte, 64<<10)
	var sent int
	for {
		n, err := writer.Write(block)
		sent += n
		if err != nil {
			if !errors.Is(err, yamux.ErrTimeout) || sent == 0 {
				t.Fatalf("expected backpressure, wrote %d bytes: %v", sent, err)
			}
			break
		}
	}
	phone.send([]byte("live"))
	desktop.receive([]byte("live"))
	stalled.Reset()
	writer.SetReadDeadline(time.Now().Add(ioTimeout))
	if _, err := writer.Read(make([]byte, 1)); !errors.Is(err, yamux.ErrStreamReset) {
		t.Fatalf("cancellation must reset the other end, got %v", err)
	}
	desktop.send([]byte("still live"))
	phone.receive([]byte("still live"))
	next, peer := client.pair(host)
	next.send([]byte("reused"))
	peer.receive([]byte("reused"))
}

func TestSeparateHostAndClientLinkLimits(t *testing.T) {
	t.Parallel()
	f := relay(t, online())
	var firstHost, firstClient link
	for i := range 32 {
		h := grant("host", "a", fmt.Sprintf("desktop-%d", i/8), "one")
		h.Route = fmt.Sprintf("%064x", i)
		c := grant("client", "a", fmt.Sprintf("phone-%d", i/8), "one")
		c.Route = h.Route
		host, client := f.connect(h), f.connect(c)
		if i == 0 {
			firstHost, firstClient = host, client
		}
		if i == 7 {
			h.Route = hostA.Route
			f.reject(h, 429)
			f.reject(c, 429)
		}
	}
	f.reject(hostA, 429)
	f.reject(grant("client", "0", "another-phone", "one"), 429)
	phone, desktop := firstClient.pair(firstHost)
	firstClient.Close()
	phone.closed()
	desktop.closed()
	f.connect(grant("client", "0", "phone-0", "one")).pair(firstHost)
	f.connect(hostB)
	f.connect(clientB)
}

func TestStreamCapacity(t *testing.T) {
	t.Parallel()
	t.Run("node excludes idle links", func(t *testing.T) {
		config := online()
		config.MaxTunnels = 1
		f := relay(t, config)
		a, idle := f.connect(hostA), f.connect(clientA)
		b, client := f.connect(hostB), f.connect(clientB)
		phone, desktop := client.pair(b)
		f.reject(clientB, 503)
		idle.refused(503)
		client.refused(503)
		phone.send([]byte("ok"))
		desktop.receive([]byte("ok"))
		phone.end()
		desktop.eof()
		idle.refused(503)
		desktop.end()
		phone.eof()
		phone, desktop = idle.pair(a)
		phone.send([]byte("next"))
		desktop.receive([]byte("next"))
	})
	t.Run("account across desktops", func(t *testing.T) {
		config := online()
		config.MaxAccountTunnels = 1
		f := relay(t, config)
		a := f.connect(hostA)
		f.connect(grant("host", "c", "desktop-c", "one"))
		other := grant("client", "c", "phone-c", "one")
		idle := f.connect(other)
		f.connect(clientA).pair(a)
		f.reject(other, 429)
		idle.refused(429)
		b := f.connect(hostB)
		f.connect(clientB).pair(b)
	})
	t.Run("both sessions across links and routes", func(t *testing.T) {
		f := relay(t, online())
		a := f.connect(hostA)
		c := f.connect(grant("host", "c", "desktop-c", "one"))
		sameHost := f.connect(grant("client", "a", "phone-c", "one"))
		sameClient := f.connect(grant("client", "c", clientA.SessionID, "one"))
		clients := []link{f.connect(clientA), f.connect(clientA)}
		for i := range 24 {
			clients[i%2].pair(a)
		}
		f.reject(clientA, 429)
		sameHost.refused(429)
		sameClient.refused(429)
		f.connect(grant("client", "c", "phone-c", "one")).pair(c)
	})
}
