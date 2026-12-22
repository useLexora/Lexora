package tunnel

import (
	"errors"
	"sync"
	"sync/atomic"

	yamux "github.com/libp2p/go-yamux/v5"
)

// Account for the receive windows offered to phones, including SYNs that
// arrived before AcceptStream and admission. A slow consumer cannot make
// every idle client allocate an entire per-session buffer budget at once.
const maxReceiveWindows = 256 << 20

type window struct {
	mu    sync.Mutex
	total *atomic.Int64
	bytes int64
}

func (h *Hub) newWindow() (yamux.MemoryManager, error) {
	return &window{total: &h.windows}, nil
}

func (w *window) ReserveMemory(size int, _ uint8) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.bytes >= 0 {
		if w.total.Add(int64(size)) <= maxReceiveWindows {
			w.bytes += int64(size)
			return nil
		}
		w.total.Add(-int64(size))
	}
	return errors.New("relay receive budget exhausted")
}

func (w *window) ReleaseMemory(size int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.bytes >= 0 {
		n := min(w.bytes, int64(size))
		w.bytes -= n
		w.total.Add(-n)
	}
}

func (w *window) Done() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.bytes >= 0 {
		w.total.Add(-w.bytes)
		w.bytes = -1
	}
}
