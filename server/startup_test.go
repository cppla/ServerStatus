package main

import (
	"bytes"
	"context"
	"flag"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Run the real command in a child so the test covers listener setup, file
// locking and os.Exit on a rejected start.
func TestFailedStartPreservesLiveLedger(t *testing.T) {
	const helper = "SERVERSTATUS_TEST_START"
	if os.Getenv(helper) == "1" {
		flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ExitOnError)
		os.Args = os.Args[:1]
		main()
		return
	}
	app := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, app)
	send(rawReport(100, 200))
	send(rawReport(600, 900))
	send(rawReport(700, 1200))
	stats := mustRead(t, app.opts.StatsPath)
	journal := mustRead(t, app.journalPath())

	held, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	addr := held.Addr().String()
	const free = "127.0.0.1:0"
	for _, test := range []struct{ name, http, agent, message string }{
		{"HTTP occupied", addr, free, "HTTP server:"},
		{"agent occupied", free, addr, "agent server:"},
		{"same ledger on separate ports", free, free, errStatsLocked.Error()},
	} {
		t.Run(test.name, func(t *testing.T) {
			if test.http == free && test.agent == free {
				lock, err := lockStats(app.opts.StatsPath)
				if err != nil {
					t.Fatal(err)
				}
				defer lock.Close()
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestFailedStartPreservesLiveLedger$")
			cmd.Env = append(os.Environ(), helper+"=1", "HTTP_ADDR="+test.http, "AGENT_ADDR="+test.agent,
				"CONFIG_PATH="+app.opts.ConfigPath, "STATS_PATH="+app.opts.StatsPath, "WEB_DIR="+app.opts.WebDir)
			out, err := cmd.CombinedOutput()
			if err == nil || cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 1 || !strings.Contains(string(out), test.message) {
				t.Fatalf("second server: %v, output %s", err, out)
			}
			if !bytes.Equal(stats, mustRead(t, app.opts.StatsPath)) || !bytes.Equal(journal, mustRead(t, app.journalPath())) {
				t.Fatal("failed start changed the active snapshot or its journal")
			}
		})
	}
	send(rawReport(730, 1270))
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.cancel()
	checkInterfaceUsage(t, restarted, 630, 1070, false)
}
