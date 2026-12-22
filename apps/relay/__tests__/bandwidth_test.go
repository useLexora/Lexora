package tunnel_test

import (
	"bytes"
	"fmt"
	"io"
	"testing"
	"time"
)

func (f *fixture) accountLinks(i int) (link, link) {
	id, route := fmt.Sprint(i), fmt.Sprintf("%064x", i)
	until := time.Now().Add(time.Hour)
	return f.connect(lease{"host", route, "host-" + id, id, until}),
		f.connect(lease{"client", route, "phone-" + id, id, until})
}

func TestReconnectDoesNotRefillBandwidth(t *testing.T) {
	for _, scope := range []string{"account", "session"} {
		t.Run(scope, func(t *testing.T) {
			t.Parallel()
			config := online()
			if scope == "account" {
				config.AccountBps = 10
			} else {
				config.SessionBps = 10
			}
			f := relay(t, config)
			start := time.Now()
			for i := range 5 {
				h, c := f.accountLinks(1)
				p, d := c.pair(h)
				d.send([]byte{byte(i)})
				p.receive([]byte{byte(i)})
				h.Close()
				c.closed()
			}
			// Only the first byte may be sent from the initial burst.
			if time.Since(start) < 400*time.Millisecond {
				t.Fatal("reopening both links replenished a depleted bucket")
			}
		})
	}
}

func TestFragmentedDownloadSharesByAccount(t *testing.T) {
	t.Parallel()
	config := online()
	config.NodeBps = 120000
	f := relay(t, config)
	// Three accounts send bulk data. The fourth splits the same kind of
	// transfer across eight streams with only 512 bytes in flight on each.
	for i := range 3 {
		h, c := f.accountLinks(i)
		_, d := c.pair(h)
		d.send(make([]byte, 128<<10))
	}
	h, c := f.accountLinks(3)
	done := make(chan error, 8)
	start := time.Now()
	for i := range cap(done) {
		p, d := c.pair(h)
		go func() {
			d.SetWriteDeadline(start.Add(6 * time.Second))
			p.SetReadDeadline(start.Add(6 * time.Second))
			want := bytes.Repeat([]byte{byte(i + 1)}, 512)
			got := make([]byte, len(want))
			for range 16 {
				if _, err := d.Write(want); err != nil {
					done <- err
					return
				}
				if _, err := io.ReadFull(p, got); err != nil || !bytes.Equal(got, want) {
					done <- fmt.Errorf("incomplete or incorrect download: %v", err)
					return
				}
			}
			done <- nil
		}()
	}
	for range cap(done) {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	// Equal service is ~2 s. Allow for burst credit and scheduling jitter,
	// but not a permanent priority lane for the fragmented download.
	if elapsed := time.Since(start); elapsed < 1200*time.Millisecond || elapsed > 5*time.Second {
		t.Fatalf("fragmentation distorted account share: %s", elapsed)
	}
}

func TestCrowdedAccountMakesProgressOnEveryStream(t *testing.T) {
	t.Parallel()
	config := online()
	config.NodeBps = 100000
	config.MaxAccountTunnels = 24
	f := relay(t, config)
	data := bytes.Repeat([]byte{42}, 30000)
	for i := range 36 {
		h, c := f.accountLinks(i)
		_, d := c.pair(h)
		d.send(data)
	}
	h, c := f.accountLinks(36)
	var downloads []stream
	for range 24 {
		p, d := c.pair(h)
		d.send(data)
		downloads = append(downloads, p)
	}
	deadline := time.Now().Add(5 * time.Second)
	for i, p := range downloads {
		p.SetReadDeadline(deadline)
		var b [1]byte
		if _, err := io.ReadFull(p, b[:]); err != nil || b[0] != data[0] {
			t.Fatalf("no progress on stream %d: %v", i, err)
		}
	}
}

func TestPolicyChangeReleasesQueuedTrafficAfterRevocation(t *testing.T) {
	t.Parallel()
	config := online()
	config.AccountBps = 1
	f := relay(t, config)
	a, b := f.connect(hostA), f.connect(hostB)
	first, second := f.connect(clientA), f.connect(clientB)
	p, d := first.pair(a)
	other, source := second.pair(b)
	payload := bytes.Repeat([]byte{3}, 2048)
	d.send(payload)
	source.send(payload)
	p.receive(payload[:1])
	other.receive(payload[:1])
	config.AccountBps = 0
	config.Revoked = []string{clientA.SessionID}
	f.update(config)
	f.report()
	first.closed()
	d.resetWithin(ioTimeout)
	other.receive(payload[1:])
}
