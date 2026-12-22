package tunnel_test

import (
	"bytes"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/libp2p/go-yamux/v5"
)

func (s stream) end() {
	s.t.Helper()
	if err := s.CloseWrite(); err != nil {
		s.t.Fatal(err)
	}
}

func (s stream) eof() {
	s.t.Helper()
	s.SetReadDeadline(time.Now().Add(ioTimeout))
	if n, err := s.Read(make([]byte, 1)); n != 0 || err != io.EOF {
		s.t.Fatalf("expected clean FIN, got %d bytes, %v", n, err)
	}
}

func (s stream) resetWithin(timeout time.Duration) {
	s.t.Helper()
	s.SetReadDeadline(time.Now().Add(timeout))
	if _, err := io.ReadAll(s); !errors.Is(err, &yamux.StreamError{Remote: true}) {
		s.t.Fatalf("expected remote reset, got %v", err)
	}
}

func TestHalfClosePreservesReply(t *testing.T) {
	for _, first := range []string{"phone", "desktop"} {
		for _, rate := range []string{"unlimited", "limited"} {
			t.Run(first+"/"+rate, func(t *testing.T) {
				t.Parallel()
				config := online()
				if rate == "limited" {
					config.NodeBps = 4096
				}
				f := relay(t, config)
				host, client := f.connect(hostA), f.connect(clientA)
				src, dst := client.pair(host)
				if first == "desktop" {
					src, dst = dst, src
				}
				src.send([]byte("request"))
				src.end()
				dst.receive([]byte("request"))
				dst.eof()
				dst.send([]byte("ok"))
				dst.end()
				src.receive([]byte("ok"))
				src.eof()
			})
		}
	}
}

func TestConcurrentHalfClosesShareBandwidth(t *testing.T) {
	t.Parallel()
	config := online()
	config.NodeBps = 4096
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	phone1, desktop1 := client.pair(host)
	phone2, desktop2 := client.pair(host)
	phone1.end()
	desktop2.end()
	desktop1.eof()
	phone2.eof()
	up, down := bytes.Repeat([]byte{1}, 1024), bytes.Repeat([]byte{2}, 1024)
	started := time.Now()
	phone2.send(up)
	desktop1.send(down)
	phone2.end()
	desktop1.end()
	desktop2.receive(up)
	desktop2.eof()
	phone1.receive(down)
	phone1.eof()
	if elapsed := time.Since(started); elapsed < 400*time.Millisecond {
		t.Fatalf("half-closed streams bypassed shared rate: %s", elapsed)
	}
}

func TestResetAfterFINReleasesIdleStream(t *testing.T) {
	for _, first := range []string{"phone", "desktop"} {
		t.Run(first, func(t *testing.T) {
			t.Parallel()
			config := online()
			config.MaxTunnels = 2
			f := relay(t, config)
			host, client := f.connect(hostA), f.connect(clientA)
			src, dst := client.pair(host)
			if first == "desktop" {
				src, dst = dst, src
			}
			phone, desktop := client.pair(host)
			src.end()
			dst.eof()
			src.Reset()
			for deadline := time.Now().Add(ioTimeout); dst.Session().NumStreams() != 1; {
				if time.Now().After(deadline) {
					t.Fatal("FIN followed by RST left the opposite writer open")
				}
				time.Sleep(time.Millisecond)
			}
			if _, err := dst.Write([]byte("cancelled")); !errors.Is(err, &yamux.StreamError{Remote: true}) {
				t.Fatalf("expected remote reset after FIN, got %v", err)
			}
			phone.send([]byte("live"))
			desktop.receive([]byte("live"))
			next, peer := client.pair(host)
			next.send([]byte("reused"))
			peer.receive([]byte("reused"))
		})
	}
}

func TestResetInterruptsThrottledReply(t *testing.T) {
	t.Parallel()
	config := online()
	config.NodeBps = 256
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	phone.end()
	desktop.eof()
	desktop.send(make([]byte, 4096))
	phone.receive([]byte{0})
	desktop.Reset()
	phone.resetWithin(ioTimeout)
}

func TestAbandonedHalfCloseTimesOut(t *testing.T) {
	t.Parallel()
	config := online()
	config.MaxTunnels = 1
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	phone, desktop := client.pair(host)
	phone.end()
	desktop.eof()
	client.refused(503)
	phone.resetWithin(30*time.Second + ioTimeout)
	next, peer := client.pair(host)
	next.send([]byte("reused"))
	peer.receive([]byte("reused"))
}
