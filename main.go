package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func main() {
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run() error {
	bind := flag.String("bind", "127.0.0.1", "Address to listen on")
	port := flag.String("port", env("PORT", "8080"), "Port to listen on")
	path := flag.String("db", env("HOOKBENCH_DB", "hookbench.sqlite3"), "SQLite file")
	flag.Parse()
	password := os.Getenv("HOOKBENCH_PASSWORD")
	if password == "" {
		return errors.New("set HOOKBENCH_PASSWORD before starting")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, err := openStore(*path)
	if err != nil {
		return fmt.Errorf("cannot open event database: %w", err)
	}
	defer db.Close()
	app := newApplication(sqliteEventStore{db: db}, password)
	addr := net.JoinHostPort(*bind, *port)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("cannot listen: %w", err)
	}
	server := &http.Server{
		Handler:           app,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	log.Print("HookBench listening on ", listener.Addr())
	return serve(ctx, listener, server, app, 20*time.Second)
}

// Stop accepting connections on shutdown, wait for active operations, then
// close any stragglers. The caller closes persistence only after serving ends.
func serve(ctx context.Context, listener net.Listener, server *http.Server, app *application, drainTimeout time.Duration) error {
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	select {
	case err := <-done:
		app.draining.Store(true)
		return err
	case <-ctx.Done():
		app.draining.Store(true)
		shutdownCtx, cancel := context.WithTimeout(context.Background(), drainTimeout)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			_ = server.Close()
			<-done
			return fmt.Errorf("graceful shutdown: %w", err)
		}
		err := <-done
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}
