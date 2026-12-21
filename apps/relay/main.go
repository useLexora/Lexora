package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/useLexora/Lexora/apps/relay/internal/tunnel"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	docker := os.Getenv("RELAY_DOCKER") == "1"
	addr := os.Getenv("RELAY_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || !(net.ParseIP(host).IsLoopback() || docker && host == "0.0.0.0") {
		return errors.New("RELAY_LISTEN must use loopback, or 0.0.0.0 inside a private Docker network")
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer ln.Close()
	handler, err := tunnel.New(os.Getenv("CLOUD_ORIGIN"), os.Getenv("RELAY_NODE_KEY"), docker)
	if err != nil {
		return err
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      12 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8192,
	}
	stop, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	exited := make(chan error, 1)
	go func() { exited <- srv.Serve(ln) }()
	select {
	case err := <-exited:
		handler.Close()
		return err
	case <-stop.Done():
	}
	ctx, finish := context.WithTimeout(context.Background(), 8*time.Second)
	defer finish()
	if err := handler.Shutdown(ctx); err != nil {
		log.Print("relay drain deadline reached")
	}
	if err := srv.Shutdown(ctx); err != nil {
		return srv.Close()
	}
	return nil
}
