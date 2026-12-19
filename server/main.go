package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func main() {
	var opts Options
	var legacyBind string
	var legacyPort int
	var printVersion bool

	flag.StringVar(&opts.ConfigPath, "config", envOr("CONFIG_PATH", "config.json"), "configuration file")
	flag.StringVar(&opts.ConfigPath, "c", envOr("CONFIG_PATH", "config.json"), "configuration file (shorthand)")
	flag.StringVar(&opts.StatsPath, "stats", os.Getenv("STATS_PATH"), "persistent stats JSON file")
	flag.StringVar(&opts.WebDir, "web-dir", envOr("WEB_DIR", "../web"), "WebUI directory")
	flag.StringVar(&opts.WebDir, "d", envOr("WEB_DIR", "../web"), "WebUI directory (shorthand)")
	flag.StringVar(&opts.HTTPAddr, "http", envOr("HTTP_ADDR", ":8080"), "HTTP listen address")
	flag.StringVar(&opts.AgentAddr, "agent", envOr("AGENT_ADDR", ":35601"), "agent TCP listen address")
	flag.StringVar(&legacyBind, "bind", "", "agent bind address (legacy compatibility)")
	flag.StringVar(&legacyBind, "b", "", "agent bind address (legacy shorthand)")
	flag.IntVar(&legacyPort, "port", 0, "agent TCP port (legacy compatibility)")
	flag.IntVar(&legacyPort, "p", 0, "agent TCP port (legacy shorthand)")
	flag.BoolVar(&opts.Verbose, "verbose", envBool("VERBOSE"), "verbose HTTP logging")
	flag.BoolVar(&opts.Verbose, "v", envBool("VERBOSE"), "verbose HTTP logging (shorthand)")
	flag.BoolVar(&printVersion, "version", false, "print version and exit")
	flag.Parse()

	if printVersion {
		fmt.Printf("serverstatus %s commit=%s built=%s\n", version, commit, buildTime)
		return
	}
	if opts.StatsPath == "" {
		opts.StatsPath = filepath.Join(opts.WebDir, "json", "stats.json")
	}
	if legacyPort != 0 || legacyBind != "" {
		if legacyPort == 0 {
			legacyPort = 35601
		}
		opts.AgentAddr = net.JoinHostPort(legacyBind, strconv.Itoa(legacyPort))
	}
	opts.AdminToken = os.Getenv("ADMIN_TOKEN")
	opts.CORSOrigin = os.Getenv("ADMIN_CORS_ORIGIN")
	opts.InsecureCallbackTLS = envBool("INSECURE_CALLBACK_TLS")

	if err := os.MkdirAll(filepath.Dir(opts.StatsPath), 0o755); err != nil {
		fatalf("create stats directory: %v", err)
	}
	// A supervisor can stop us immediately after the first successful probe.
	// Register before either listener can report readiness.
	reloadSignals := make(chan os.Signal, 1)
	stopSignals := make(chan os.Signal, 1)
	signal.Notify(reloadSignals, syscall.SIGHUP)
	signal.Notify(stopSignals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT)
	defer signal.Stop(reloadSignals)
	defer signal.Stop(stopSignals)

	// Failed starts must not run App.Close: its final snapshot would replace
	// the active writer's journal revision. Reserve both ports before loading
	// the ledger and hold its lock across restore, serving and the final flush.
	httpListener, err := net.Listen("tcp", opts.HTTPAddr)
	if err != nil {
		fatalf("HTTP server: %v", err)
	}
	agentListener, err := net.Listen("tcp", opts.AgentAddr)
	if err != nil {
		fatalf("agent server: %v", err)
	}
	statsLock, err := lockStats(opts.StatsPath)
	if err != nil {
		fatalf("lock stats %s: %v", opts.StatsPath, err)
	}
	defer statsLock.Close()

	app, err := NewApp(opts)
	if err != nil {
		fatalf("start: %v", err)
	}
	app.StartBackground()

	httpServer := app.HTTPServer()
	agentServer := NewAgentServer(app)
	errorsChannel := make(chan error, 2)
	go func() {
		app.logger.Printf("HTTP listening on %s", httpListener.Addr())
		if err := httpServer.Serve(httpListener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errorsChannel <- fmt.Errorf("HTTP server: %w", err)
		}
	}()
	go func() {
		if err := agentServer.Serve(agentListener); err != nil {
			errorsChannel <- fmt.Errorf("agent server: %w", err)
		}
	}()

	var fatalErr error
	for {
		select {
		case <-reloadSignals:
			if apiErr := app.ReloadConfig(); apiErr != nil {
				app.logger.Printf("reload config: %s", apiErr.Message)
				continue
			}
			app.logger.Printf("configuration reloaded; generation=%d", app.generation.Load())
			continue
		case signalValue := <-stopSignals:
			app.logger.Printf("received %s; shutting down", signalValue)
		case fatalErr = <-errorsChannel:
			app.logger.Printf("fatal: %v", fatalErr)
		}
		break
	}
	app.cancel()
	shutdownContext, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	_ = httpServer.Shutdown(shutdownContext)
	cancel()
	app.Close()
	if fatalErr != nil {
		os.Exit(1)
	}
}

func envOr(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func envBool(name string) bool {
	parsed, _ := strconv.ParseBool(strings.TrimSpace(os.Getenv(name)))
	return parsed
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "serverstatus: "+format+"\n", args...)
	os.Exit(1)
}
