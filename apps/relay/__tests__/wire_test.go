package tunnel_test

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/iotest"
	"time"
)

// A cancelled open must not consume the last slot until the half-close timeout.
func TestResetWhileOpeningReleasesCapacity(t *testing.T) {
	config := online()
	config.MaxTunnels = 1
	f := relay(t, config)
	host := f.connect(hostA)
	conn := f.dial(request(f.issue(clientA)), 101)
	conn.SetWriteDeadline(time.Now().Add(ioTimeout))
	var frames []byte
	for _, frame := range []struct{ id, flags uint32 }{{1, 1}, {1, 4}, {1, 8}, {3, 1}} {
		frames = binary.BigEndian.AppendUint32(frames, 1<<16|frame.flags)
		frames = binary.BigEndian.AppendUint32(frames, frame.id)
		frames = binary.BigEndian.AppendUint32(frames, 0)
	}
	frames = append(frames, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 1, 'x')
	if _, err := conn.Write(frames); err != nil {
		t.Fatal(err)
	}
	// The first SYN may already have reached the host when the RST arrives.
	for range 2 {
		d := host.accept()
		d.SetReadDeadline(time.Now().Add(ioTimeout))
		buf := make([]byte, 1)
		if n, _ := d.Read(buf); n == 1 && buf[0] == 'x' {
			return
		}
	}
	t.Fatal("next stream did not receive its data")
}

func TestHostCancellationDoesNotOccupyLastSlot(t *testing.T) {
	config := online()
	config.MaxTunnels = 1
	f := relay(t, config)
	host, client := f.connect(hostA), f.connect(clientA)
	client.open()
	d := host.accept()
	d.end()
	d.Reset()
	// The relay must process both frames before the next opening.
	if _, err := host.Ping(); err != nil {
		t.Fatal(err)
	}
	next, peer := client.pair(host)
	next.send([]byte("ok"))
	peer.receive([]byte("ok"))
}

type fragmentedUpgrade struct{ http.ResponseWriter }

func (w fragmentedUpgrade) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		rw.Reader = bufio.NewReader(iotest.OneByteReader(rw.Reader))
	}
	return conn, rw, err
}

func TestResetRespectsYamuxFrameBoundaries(t *testing.T) {
	for _, mode := range []string{"coalesced", "fragmented"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			config := online()
			config.MaxTunnels = 1
			f := relay(t, config)
			host := f.connect(hostA)
			if mode == "fragmented" {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					f.hub.ServeHTTP(fragmentedUpgrade{w}, r)
				}))
				t.Cleanup(server.Close)
				f.addr = server.Listener.Addr().String()
			}
			conn := f.dial(request(f.issue(clientA)), 101)
			conn.SetWriteDeadline(time.Now().Add(ioTimeout))
			send := func(parts ...[]byte) {
				t.Helper()
				if _, err := conn.Write(bytes.Join(parts, nil)); err != nil {
					t.Fatal(err)
				}
			}
			header := func(kind byte, flags uint16, id, length uint32) []byte {
				b := binary.BigEndian.AppendUint16([]byte{0, kind}, flags)
				b = binary.BigEndian.AppendUint32(b, id)
				return binary.BigEndian.AppendUint32(b, length)
			}
			const data, update, syn, fin, rst = 0, 1, 1, 4, 8
			reset := header(update, rst, 1, 429)
			payload := bytes.Repeat(reset, 5)
			send(header(update, syn, 1, 0), header(data, 0, 1, uint32(len(payload))), payload, header(update, fin, 1, 0))
			first := host.accept()
			first.receive(payload)
			first.eof()

			// The RST length is a code, not a body. The next SYN must reuse the slot.
			send(reset, header(update, syn, 3, 0), header(data, 0, 3, 2), []byte("ok"))
			next := host.accept()
			next.receive([]byte("ok"))
			send(header(data, 0, 3, ^uint32(0)))
			next.resetWithin(ioTimeout)
			phone, desktop := f.connect(clientA).pair(host)
			phone.send([]byte("live"))
			desktop.receive([]byte("live"))
		})
	}
}
