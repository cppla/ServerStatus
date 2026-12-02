package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestLegacyMonitorResultsUseConfiguredNames(t *testing.T) {
	monitors := []MonitorConfig{{Name: "payments;asia"}, {Name: "a=12;b"}, {Name: "backup"}}
	names := legacyMonitorOrder(monitors)
	got := legacyMonitorResults(names, "a=12;b=3;backup=failed;payments;asia=0ms")
	want := [][2]string{{"a=12;b", "3"}, {"backup", "failed"}, {"payments;asia", "0ms"}}
	if !slices.Equal(got, want) {
		t.Fatalf("decoded monitor results: %v", got)
	}
	if got := legacyMonitorResults(names, "custom-probe=4"); got != nil {
		t.Fatalf("unexpected data should retain the original custom string: %v", got)
	}
}

func TestOfflineMonitorTargetsMatchAgentHandshake(t *testing.T) {
	doc := minimalTestConfig()
	doc["monitors"] = []any{
		map[string]any{"name": "edge", "host": "tcp://127.0.0.1:80", "type": "tcp"},
		map[string]any{"name": "edge", "host": "TCP://[::1]:443/", "type": "tcp"},
		map[string]any{"name": "site", "host": "https://example.test/status", "type": "https"},
	}
	app := newTestApp(t, doc)
	names := []string{"edge", "edge (2)", "site"}
	if targets, ok := app.SnapshotStats()["monitor_targets"].([]string); !ok || !slices.Equal(targets, names) {
		t.Fatalf("configured targets in offline snapshot: %v", targets)
	}
	client, server := net.Pipe()
	defer client.Close()
	go NewAgentServer(app).handleConnection(server)
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	reader := bufio.NewReader(client)
	readContains(t, reader, "Authentication required")
	fmt.Fprintln(client, "s01:secret")
	readContains(t, reader, "Authentication successful")
	readContains(t, reader, "You are connecting via:")
	for i, host := range []string{"127.0.0.1:80", "[::1]:443", "https://example.test/status"} {
		line := readContains(t, reader, `"monitor":`)
		var record MonitorConfig
		if err := json.Unmarshal([]byte(line), &record); err != nil || record.Name != names[i] || record.Host != host {
			t.Fatalf("monitor %d: %s (%v)", i, line, err)
		}
	}
}

func TestAgentProtocolAndTrafficState(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serveDone := make(chan error, 1)
	go func() { serveDone <- NewAgentServer(app).Serve(listener) }()

	connection, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	reader := bufio.NewReader(connection)
	readContains(t, reader, "Authentication required")
	if _, err := fmt.Fprintln(connection, "s01:secret"); err != nil {
		t.Fatal(err)
	}
	readContains(t, reader, "Authentication successful")
	readContains(t, reader, "You are connecting via: IPv4")
	readContains(t, reader, `"monitor":0`)

	if _, err := fmt.Fprintln(connection, "pong on"); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(connection, `update {"network_in":0,"cpu":0,"ping_10010":0,"PING_189":0,"ping_10086":null,"time_10010":-1,"tcp":0}`); err != nil {
		t.Fatal(err)
	}
	readContains(t, reader, "0")
	partial := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	wantMissing := []string{
		"uptime", "load_1", "load_5", "load_15", "ping_10086", "time_189", "time_10086",
		"udp_count", "process_count", "thread_count", "network_rx", "network_tx",
		"memory_total", "memory_used", "swap_total", "swap_used", "hdd_total", "hdd_used", "io_read", "io_write",
	}
	if missing, ok := partial["missing_metrics"].([]string); !ok || !slices.Equal(missing, wantMissing) {
		t.Fatalf("missing or null telemetry: got %v, want %v", missing, wantMissing)
	}
	if partial["cpu"] != 0 || partial["ping_10086"] != float64(0) || partial["udp_count"] != int64(0) || partial["time_10010"] != int64(-1) {
		t.Fatalf("legacy telemetry values changed: %#v", partial)
	}
	online6 := true
	update := AgentStats{
		Uptime: 90061, Load1: 1.25, Load5: 1, Load15: 0.75, CPU: 33.5, CPUCores: 4, CPUModel: "Test CPU",
		MemoryTotal: 1024, MemoryUsed: 512, SwapTotal: 128, SwapUsed: 2, HDDTotal: 10000, HDDUsed: 4000,
		NetworkRX: 123, NetworkTX: 456, NetworkIn: 1_000_000, NetworkOut: 2_000_000,
		Ping10010: 1, Ping189: 2, Ping10086: 3, Time10010: 10, Time189: 20, Time10086: 30,
		TCPCount: 10, UDPCount: 2, ProcessCount: 30, ThreadCount: 60, IORead: 1, IOWrite: 2,
		OS: "linux", Custom: "example=12", Online6: &online6,
	}
	payload, _ := json.Marshal(update)
	if _, err := fmt.Fprintf(connection, "update %s\n", payload); err != nil {
		t.Fatal(err)
	}
	readContains(t, reader, "0")

	eventually(t, time.Second, func() bool {
		servers := app.SnapshotStats()["servers"].([]any)
		server := servers[0].(map[string]any)
		return server["online4"] == true && server["online6"] == true && server["cpu_model"] == "Test CPU" && server["uptime"] == "1 天"
	})

	current := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	if _, ok := current["missing_metrics"]; ok {
		t.Fatalf("complete update marked metrics missing: %v", current["missing_metrics"])
	}
	if current["last_network_in"] != int64(0) || current["last_network_out"] != int64(2_000_000) {
		t.Fatalf("explicit zero and omitted counters were not distinguished: %#v", current)
	}
	result, apiErr := app.ResetTraffic("s01")
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	stats := result["stats"].(map[string]any)
	if stats["last_network_in"] != int64(1_000_000) {
		t.Fatalf("traffic reset result: %#v", stats)
	}
	if _, err := fmt.Fprintln(connection, `update {"network_out":2100000}`); err != nil {
		t.Fatal(err)
	}
	readContains(t, reader, "0")
	missing, _ := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)["missing_metrics"].([]string)
	if !slices.Contains(missing, "tcp_count") || !slices.Contains(missing, "ping_10010") {
		t.Fatalf("omitted metrics carried over from the previous update: %v", missing)
	}
	result, apiErr = app.ResetTraffic("s01")
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	stats = result["stats"].(map[string]any)
	if stats["last_network_in"] != int64(1_000_000) || stats["last_network_out"] != int64(2_100_000) {
		t.Fatalf("partial report cleared an unavailable counter: %#v", stats)
	}

	duplicate, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	duplicateReader := bufio.NewReader(duplicate)
	readContains(t, duplicateReader, "Authentication required")
	_, _ = fmt.Fprintln(duplicate, "s01:secret")
	readContains(t, duplicateReader, "Only one connection per user")
	_ = duplicate.Close()

	wrong, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	wrongReader := bufio.NewReader(wrong)
	readContains(t, wrongReader, "Authentication required")
	_, _ = fmt.Fprintln(wrong, "s01:wrong")
	readContains(t, wrongReader, "Wrong username")
	_ = wrong.Close()

	// A manual config edit must pass the same checks before a hot reload
	// can replace the running configuration or disconnect this agent.
	original, err := os.ReadFile(app.opts.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	doc := app.ConfigSnapshot()
	doc["monitors"] = []any{MonitorConfig{Name: "invalid", Host: "127.0.0.1:65536", Type: "tcp"}}
	edited, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(app.opts.ConfigPath, edited, 0600); err != nil {
		t.Fatal(err)
	}
	generation := app.generation.Load()
	response := performRequest(app.router(), http.MethodPost, "/api/reload", "", "test-token")
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), `"field":"host"`) ||
		app.generation.Load() != generation || app.RuntimeSnapshot().Monitors[0].Name != "example" {
		t.Fatalf("invalid hot reload: status=%d, body=%s", response.Code, response.Body)
	}
	if _, err := fmt.Fprintln(connection, `update {"cpu":17}`); err != nil {
		t.Fatal(err)
	}
	readContains(t, reader, "0")
	current = app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	if current["online4"] != true || current["cpu"] != 17 {
		t.Fatalf("original connection no longer updating: %v", current)
	}
	if err := os.WriteFile(app.opts.ConfigPath, original, 0600); err != nil {
		t.Fatal(err)
	}
	if apiErr := app.ReloadConfig(); apiErr != nil {
		t.Fatal(apiErr)
	}
	readContains(t, reader, "Server reloading")
	eventually(t, time.Second, func() bool {
		server := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
		return server["online4"] == false && server["online6"] == false
	})

	app.cancel()
	_ = listener.Close()
	select {
	case err := <-serveDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("agent server did not stop")
	}
}

func readContains(t *testing.T, reader *bufio.Reader, expected string) string {
	t.Helper()
	line, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read %q: %v", expected, err)
	}
	if !strings.Contains(line, expected) {
		t.Fatalf("expected %q in %q", expected, line)
	}
	return line
}

func TestMonitorBoundaryFollowsAllRecordsAndDisablesUpdateReplies(t *testing.T) {
	doc := minimalTestConfig()
	var monitors []any
	for i := 0; i < 20; i++ {
		monitors = append(monitors, map[string]any{
			"name": fmt.Sprintf("monitor-%d", i), "host": "https://example.org", "interval": 60, "type": "https",
		})
	}
	doc["monitors"] = monitors
	app := newTestApp(t, doc)
	client, server := net.Pipe()
	defer client.Close()
	go NewAgentServer(app).handleConnection(server)
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	reader := bufio.NewReader(client)
	readContains(t, reader, "Authentication required")
	_, _ = fmt.Fprintln(client, "s01:secret")
	readContains(t, reader, "Authentication successful")
	readContains(t, reader, "You are connecting via: IPv4")
	if _, err := fmt.Fprint(client, "pong on\nmonitors end\npong off\n"); err != nil {
		t.Fatal(err)
	}
	for i := range monitors {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		var record struct{ Monitor int }
		if err := json.Unmarshal([]byte(line), &record); err != nil || record.Monitor != i {
			t.Fatalf("monitor %d: %q (%v)", i, line, err)
		}
	}
	readContains(t, reader, "monitors end")
	// The second boundary confirms that the update produced no pending ACK.
	if _, err := fmt.Fprint(client, "update {\"cpu\":42}\nmonitors end\n"); err != nil {
		t.Fatal(err)
	}
	readContains(t, reader, "monitors end")
}
