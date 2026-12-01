package main

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"
)

func TestTrafficAfterRebootBetweenReports(t *testing.T) {
	for _, scenario := range []struct {
		name              string
		raw, oldUp, newUp int64
		gap               time.Duration
		restart           bool
		want              int64
	}{
		{"higher", 1800, 604800, 300, 10 * time.Minute, false, 2800},
		{"equal", 1100, 604800, 300, 10 * time.Minute, false, 2100},
		{"lower", 200, 604800, 300, 10 * time.Minute, false, 1200},
		{"long-gap-and-server-restart", 200, 3660, 7200, 72 * time.Hour, true, 1200},
		{"one-second-uptime-adjustment", 1800, 604800, 604799, time.Second, false, 1700},
		{"uptime-omitted", 1800, 604800, 0, 10 * time.Minute, false, 1700},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				time.Sleep(time.Until(time.Date(time.Now().Year()+1, time.January, 5, 12, 0, 0, 0, time.Local)))
				a := newTestApp(t, minimalTestConfig())
				connect := func() (net.Conn, *bufio.Reader) {
					c, server := net.Pipe()
					go NewAgentServer(a).handleConnection(server)
					r := bufio.NewReader(c)
					readContains(t, r, "Authentication required")
					fmt.Fprintln(c, "s01:secret")
					readContains(t, r, "Authentication successful")
					readContains(t, r, "You are connecting")
					readContains(t, r, "monitor")
					fmt.Fprintln(c, "pong on")
					return c, r
				}
				sample := func(c net.Conn, r *bufio.Reader, raw, uptime int64) {
					t.Helper()
					report := fmt.Sprintf(`{"network_in":%d}`, raw)
					if uptime > 0 {
						report = fmt.Sprintf(`{"network_in":%d,"uptime":%d}`, raw, uptime)
					}
					if _, err := fmt.Fprintln(c, "update", report); err != nil {
						t.Fatal(err)
					}
					readContains(t, r, "0")
				}
				c, r := connect()
				sample(c, r, 100, scenario.oldUp-1)
				time.Sleep(time.Second)
				sample(c, r, 1100, scenario.oldUp)
				c.Close()
				synctest.Wait()
				if scenario.restart {
					a.Close()
				}
				time.Sleep(scenario.gap)
				if scenario.restart {
					var err error
					a, err = NewApp(a.opts)
					if err != nil {
						t.Fatal(err)
					}
					defer a.Close()
				}
				c, r = connect()
				sample(c, r, scenario.raw, scenario.newUp)
				c.Close()
				synctest.Wait()
				row := a.SnapshotStats()["servers"].([]any)[0].(map[string]any)
				if got := row["month_network_in"]; got != scenario.want {
					t.Fatalf("usage after reconnect = %v, want %d", got, scenario.want)
				}
			})
		})
	}
}

func TestTrafficResetPersistenceFailure(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	id, _, apiErr := a.connectAgent("s01", "secret", nil, 4)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	a.updateAgent("s01", id, AgentStats{NetworkIn: 100})
	a.updateAgent("s01", id, AgentStats{NetworkIn: 900})
	if err := a.PersistStats(); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(a.opts.StatsPath)
	saved := dir + "-intact"
	if err := os.Rename(dir, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	response := performRequest(a.router(), http.MethodPost, "/api/servers/s01/reset-traffic", "", "test-token")
	if response.Code != 500 || a.nodes["s01"].TrafficIn.Used != 800 {
		t.Fatalf("failed reset: status=%d usage=%d", response.Code, a.nodes["s01"].TrafficIn.Used)
	}
	a.Close()
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(saved, dir); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewApp(a.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if got := restarted.nodes["s01"].TrafficIn.Used; got != 800 {
		t.Fatalf("restored usage after failure = %d", got)
	}
	id, _, apiErr = restarted.connectAgent("s01", "secret", nil, 4)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	restarted.updateAgent("s01", id, AgentStats{NetworkIn: 920})
	response = performRequest(restarted.router(), http.MethodPost, "/api/servers/s01/reset-traffic", "", "test-token")
	if response.Code != 200 || readPersistedServer(t, restarted)["month_network_in"] != float64(0) {
		t.Fatalf("retry did not persist the reset: %s", response.Body.String())
	}
}

func TestTrafficRestoresValidFileWhenPrimaryIsDamaged(t *testing.T) {
	for _, primary := range []string{"missing", "truncated", "trailing", "empty-object", "valid"} {
		t.Run(primary, func(t *testing.T) {
			a := newTestApp(t, minimalTestConfig())
			path := a.opts.StatsPath
			legacy := func(baseline int64) map[string]any {
				return map[string]any{"updated": time.Now().Unix(), "servers": []any{map[string]any{
					"name": "node1", "type": "kvm", "host": "host1", "location": "CN",
					"last_network_in": baseline, "network_in": 700,
				}}}
			}
			if err := writeStatsFile(path+"~", legacy(100)); err != nil {
				t.Fatal(err)
			}
			var err error
			switch primary {
			case "truncated":
				err = os.WriteFile(path, []byte("{"), 0o600)
			case "trailing":
				err = os.WriteFile(path, []byte(`{"servers":[]}!`), 0o600)
			case "empty-object":
				err = os.WriteFile(path, []byte("{}"), 0o600)
			case "valid":
				err = writeStatsFile(path, legacy(200))
			}
			if err != nil {
				t.Fatal(err)
			}
			restarted, err := NewApp(a.opts)
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			id, _, apiErr := restarted.connectAgent("s01", "secret", nil, 4)
			if apiErr != nil {
				t.Fatal(apiErr)
			}
			restarted.updateAgent("s01", id, AgentStats{NetworkIn: 800})
			want := int64(700)
			if primary == "valid" {
				want = 600
			}
			if got := restarted.nodes["s01"].TrafficIn.Used; got != want {
				t.Fatalf("usage = %d, want %d", got, want)
			}
		})
	}
}
