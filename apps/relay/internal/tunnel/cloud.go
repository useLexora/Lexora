package tunnel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"syscall"
	"time"
)

var tokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
var routePattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var errDenied = errors.New("ticket rejected")
var errUnavailable = errors.New("control unavailable")

type lease struct {
	generation int32
	ExpiresAt  time.Time `json:"expiresAt"`
	Role       string    `json:"role"`
	Route      string    `json:"route"`
	SessionID  string    `json:"sessionId"`
	AccountID  string    `json:"accountId"`
}

type control struct {
	origin string
	key    string
	http   *http.Client
}

func (c control) post(ctx context.Context, path string, input, output any, limit int64) error {
	body, err := json.Marshal(input)
	if err != nil {
		return errUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.origin+"/internal/relay/"+path, bytes.NewReader(body))
	if err != nil {
		return errUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return errUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		return errDenied
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return errUnavailable
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || int64(len(data)) > limit || json.Unmarshal(data, output) != nil {
		return errUnavailable
	}
	return nil
}

func (c control) consume(ctx context.Context, ticket string) (lease, error) {
	var l lease
	if err := c.post(ctx, "consume", map[string]string{"ticket": ticket}, &l, 4096); err != nil {
		return lease{}, err
	}
	if !l.ExpiresAt.After(time.Now()) || !routePattern.MatchString(l.Route) || (l.Role != "host" && l.Role != "client") || l.SessionID == "" || l.AccountID == "" {
		return lease{}, errDenied
	}
	return l, nil
}

func privateAddress(_, address string, _ syscall.RawConn) error {
	target, err := netip.ParseAddrPort(address)
	if err != nil || !target.Addr().IsPrivate() {
		return errors.New("Docker control connections require a private IP")
	}
	return nil
}

func New(origin, key string, docker bool) (*Hub, error) {
	cloud, err := url.Parse(origin)
	if err != nil || cloud.Hostname() == "" || cloud.User != nil || cloud.RawQuery != "" || cloud.ForceQuery || cloud.Fragment != "" ||
		(cloud.EscapedPath() != "" && cloud.EscapedPath() != "/") || (cloud.Scheme != "https" && cloud.Scheme != "http") {
		return nil, errors.New("invalid CLOUD_ORIGIN")
	}
	var transport http.RoundTripper
	if cloud.Scheme == "http" && !net.ParseIP(cloud.Hostname()).IsLoopback() {
		if !docker || !regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`).MatchString(cloud.Hostname()) {
			return nil, errors.New("HTTP requires loopback or a Docker service name")
		}
		dialer := &net.Dialer{Control: privateAddress}
		transport = &http.Transport{DialContext: dialer.DialContext}
	}
	if !tokenPattern.MatchString(key) {
		return nil, errors.New("expected a 32-byte base64url RELAY_NODE_KEY")
	}
	c := control{strings.TrimSuffix(cloud.String(), "/"), key, &http.Client{
		Transport:     transport,
		Timeout:       4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	return startHub(c), nil
}
