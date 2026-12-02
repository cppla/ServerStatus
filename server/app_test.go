package main

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func readPersistedServer(t *testing.T, app *App) map[string]any {
	t.Helper()
	data, err := os.ReadFile(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}
	var stats map[string]any
	if err := json.Unmarshal(data, &stats); err != nil {
		t.Fatal(err)
	}
	servers, ok := stats["servers"].([]any)
	if !ok || len(servers) != 1 {
		t.Fatalf("unexpected persisted servers: %#v", stats["servers"])
	}
	server, ok := servers[0].(map[string]any)
	if !ok {
		t.Fatalf("unexpected persisted server: %#v", servers[0])
	}
	return server
}

func TestTrafficCounterPeriodsAndPartialReports(t *testing.T) {
	at := time.Date(2026, time.December, 17, 0, 2, 0, 0, time.UTC)
	period := trafficPeriodStart(at, 18)
	in, out := trafficCounter{}, trafficCounter{}
	in.update(100, 100, period, at, nil)
	out.update(500, 100, period, at, nil)
	in.update(200, 110, period, at, nil)
	out.update(50, 110, period, at, nil)
	if in.Used != 100 || out.Used != 0 || out.Last != 50 {
		t.Fatalf("single-direction rollback: in=%+v out=%+v", in, out)
	}
	period = trafficPeriodStart(at.AddDate(0, 0, 1), 18)
	in.update(0, 150, period, at, nil)
	out.update(-1, 150, period, at, nil)
	if in.Period != "2026-12-18" || out.Period != "2026-11-18" {
		t.Fatalf("only the reported direction should advance: %+v %+v", in, out)
	}
	in.update(25, 160, period, at, nil)
	out.update(800, 160, period, at, nil)
	if in.Used != 25 || out.Used != 750 || out.Last != 800 || out.Period != in.Period {
		t.Fatalf("zero and missing samples established wrong usage: %+v %+v", in, out)
	}
	in.update(30, 165, trafficPeriodStart(at.AddDate(0, 0, 2), 10), at, nil)
	if in.Used != 30 || in.Period != "2026-12-18" {
		t.Fatalf("older billing date caused a second reset: %+v", in)
	}
	in.update(40, 200, trafficPeriodStart(at.AddDate(0, 1, 0), 10), at, nil)
	if in.Used != 10 || in.Period != "2027-01-10" {
		t.Fatalf("new billing day did not take effect: %+v", in)
	}
}

func TestCustomBillingPeriodCreditsIntervalOnce(t *testing.T) {
	const gb int64 = 1_000_000_000
	zone := time.FixedZone("UTC+8", 8*60*60)
	boundary := time.Date(2027, time.January, 18, 0, 0, 0, 0, zone)
	var counter trafficCounter
	check := func(at time.Time, raw, usage int64, period string) {
		t.Helper()
		counter.update(raw*gb, 0, trafficPeriodStart(at, 18), at, nil)
		if counter.Period != period || counter.Used != usage*gb {
			t.Fatalf("sample %d GB at %s: got %d bytes in %s, want %d GB in %s",
				raw, at, counter.Used, counter.Period, usage, period)
		}
	}
	check(boundary.Add(-time.Hour), 990, 0, "2026-12-18")
	check(boundary.Add(-time.Second), 1000, 10, "2026-12-18")
	check(boundary, 1012, 12, "2027-01-18")
	check(boundary.Add(time.Second), 1012, 12, "2027-01-18")
	check(boundary.Add(time.Minute), 1015, 15, "2027-01-18")
	check(boundary.AddDate(0, 3, 0), 1022, 7, "2027-04-18")

	var zero trafficCounter
	zero.update(0, 0, "2026-12-18", boundary.Add(-time.Second), nil)
	zero.update(gb, 0, "2027-01-18", boundary, nil)
	if zero.Used != gb {
		t.Fatalf("first observed zero was not used as the previous reading: %+v", zero)
	}
}

func TestTrafficPeriodSurvivesMissingFirstReport(t *testing.T) {
	for _, scenario := range []string{"online", "offline", "restart"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				app := newTestApp(t, minimalTestConfig())
				boundary := time.Date(time.Now().Year()+1, time.January, 1, 0, 0, 0, 0, time.Local)
				time.Sleep(time.Until(boundary.Add(-time.Minute)))
				connect := func() uint64 {
					id, _, err := app.connectAgent("s01", "secret", nil, 4)
					if err != nil {
						t.Fatal(err)
					}
					return id
				}
				id := connect()
				report := func(in, out int64) {
					if !app.updateAgent("s01", id, AgentStats{NetworkIn: in, NetworkOut: out}) {
						t.Fatal("update rejected")
					}
				}
				check := func(period string, in, out int64) {
					t.Helper()
					stats := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
					if stats["traffic_period_in"] != period || stats["traffic_period_out"] != period || stats["last_network_in"] != in || stats["last_network_out"] != out {
						t.Fatalf("expected period %s with baseline %d/%d, got %#v", period, in, out, stats)
					}
				}
				report(100, 200)
				report(900, 1900)
				if scenario == "restart" {
					// Close a connected server at 23:59, including its final offline snapshot.
					peer, connection := net.Pipe()
					app.nodes["s01"].Connection = connection
					go func() {
						defer peer.Close()
						_, _ = io.Copy(io.Discard, peer)
					}()
					opts := app.opts
					app.Close()
					app = nil
					time.Sleep(time.Until(boundary.Add(6 * time.Minute)))
					var err error
					app, err = NewApp(opts)
					if err != nil {
						t.Fatal(err)
					}
					defer app.Close()
					id = connect()
				} else {
					if scenario == "offline" {
						app.disconnectAgent("s01", nil, id)
					}
					time.Sleep(time.Until(boundary.Add(time.Minute)))
					check(boundary.AddDate(0, -1, 0).Format(time.DateOnly), 900, 1900)
					if scenario == "offline" {
						time.Sleep(time.Until(boundary.Add(6 * time.Minute)))
						id = connect()
					}
				}
				report(950, 2000)
				check(boundary.Format(time.DateOnly), 900, 1900)
				time.Sleep(time.Minute)
				report(960, 2030)
				check(boundary.Format(time.DateOnly), 900, 1900)
				if _, err := app.resetTraffic("s01", ""); err != nil {
					t.Fatal(err)
				}
				if err := app.ReloadConfig(); err != nil {
					t.Fatal(err)
				}
				id = connect()
				report(970, 2040)
				check(boundary.Format(time.DateOnly), 960, 2030)
			})
		})
	}
}

func TestTrafficUsageSurvivesCounterResetOfflineAndRestart(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	connect := func() uint64 {
		id, _, err := app.connectAgent("s01", "secret", nil, 4)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	id := connect()
	report := func(in, out, up int64) {
		if !app.updateAgent("s01", id, AgentStats{NetworkIn: in, NetworkOut: out, Uptime: up}) {
			t.Fatal("update rejected")
		}
	}
	check := func(rawIn, rawOut, monthIn, monthOut int64) {
		t.Helper()
		row := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
		if row["network_in"] != rawIn || row["network_out"] != rawOut ||
			row["month_network_in"] != monthIn || row["month_network_out"] != monthOut ||
			row["last_network_in"] != rawIn-monthIn || row["last_network_out"] != rawOut-monthOut {
			t.Fatalf("expected raw=%d/%d month=%d/%d, got %#v", rawIn, rawOut, monthIn, monthOut, row)
		}
	}
	report(100, 500, 100)
	report(1100, 2500, 200)
	check(1100, 2500, 1000, 2000)
	app.disconnectAgent("s01", nil, id)
	check(1100, 2500, 1000, 2000)
	id = connect()
	report(1100, 2500, 205)
	check(1100, 2500, 1000, 2000)
	// Only the aggregate inbound counter went backwards; the host stayed up.
	report(200, 2600, 210)
	check(200, 2600, 1000, 2100)
	report(300, -1, 220)
	check(300, 2600, 1100, 2100)
	app.disconnectAgent("s01", nil, id)
	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	var err error
	app, err = NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	check(300, 2600, 1100, 2100)
	id = connect()
	report(20, 50, 4) // Confirmed host reboot also accounts for the post-boot readings.
	check(20, 50, 1120, 2150)
	result, apiErr := app.resetTraffic("s01", "")
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	old := result["stats"].(map[string]any)
	if old["month_in_before"] != int64(1120) || old["month_out_before"] != int64(2150) {
		t.Fatalf("incorrect usage before reset: %#v", old)
	}
	report(22, 55, 5)
	check(22, 55, 2, 5)
	report(24, 55, 4)
	check(24, 55, 4, 5)
}

func TestDisabledTrafficSurvivesRestart(t *testing.T) {
	doc := minimalTestConfig()
	app := newTestApp(t, doc)
	id, _, err := app.connectAgent("s01", "secret", nil, 4)
	if err != nil {
		t.Fatal(err)
	}
	app.updateAgent("s01", id, AgentStats{NetworkIn: 100})
	app.updateAgent("s01", id, AgentStats{NetworkIn: 1100})
	server := doc["servers"].([]any)[0].(map[string]any)
	server["disabled"] = true
	if _, err := app.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	app.Close()
	restarted, startErr := NewApp(app.opts)
	if startErr != nil {
		t.Fatal(startErr)
	}
	defer restarted.Close()
	if len(restarted.SnapshotStats()["servers"].([]any)) != 0 || !restarted.nodes["s01"].OfflineDue.IsZero() {
		t.Fatal("disabled node was shown or scheduled for offline notification")
	}
	server["disabled"] = false
	if _, err := restarted.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	id, _, err = restarted.connectAgent("s01", "secret", nil, 4)
	if err != nil {
		t.Fatal(err)
	}
	restarted.updateAgent("s01", id, AgentStats{NetworkIn: 1100})
	row := restarted.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	if row["month_network_in"] != int64(1000) {
		t.Fatalf("lost usage after enable: %#v", row)
	}
}

func TestTrafficRestoresByUsernameWithDuplicateDisplayLabels(t *testing.T) {
	doc := minimalTestConfig()
	first := doc["servers"].([]any)[0].(map[string]any)
	second := make(map[string]any)
	for k, v := range first {
		second[k] = v
	}
	second["username"] = "second-login"
	doc["servers"] = []any{first, second}
	app := newTestApp(t, doc)
	samples := []struct {
		username       string
		start, current int64
	}{{"s01", 100, 300}, {"second-login", 1000, 1600}}
	for _, sample := range samples {
		id, _, err := app.connectAgent(sample.username, "secret", nil, 4)
		if err != nil {
			t.Fatal(err)
		}
		app.updateAgent(sample.username, id, AgentStats{NetworkIn: sample.start})
		app.updateAgent(sample.username, id, AgentStats{NetworkIn: sample.current})
	}
	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "second-login") || app.SnapshotStats()["node_state"] != nil {
		t.Fatal("snapshot contains a login name or the HTTP view exposes persistence metadata")
	}
	sameLabels, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	if sameLabels.nodes["s01"].TrafficIn.Used != 200 || sameLabels.nodes["second-login"].TrafficIn.Used != 600 {
		t.Fatalf("identical labels mixed the nodes' usage: %+v / %+v", sameLabels.nodes["s01"].TrafficIn, sameLabels.nodes["second-login"].TrafficIn)
	}
	sameLabels.Close()
	// The config can reorder or relabel nodes between service runs.
	doc["servers"] = []any{second, first}
	second["location"] = "SG"
	if err := writeConfig(app.opts.ConfigPath, doc); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	for _, sample := range samples {
		counter := restarted.nodes[sample.username].TrafficIn
		if counter.Last != sample.current || counter.Used != sample.current-sample.start {
			t.Fatalf("%s restored %+v", sample.username, counter)
		}
	}
}

func TestPublicNodeIDsSurviveReorderingAndRestart(t *testing.T) {
	doc := minimalTestConfig()
	first := doc["servers"].([]any)[0].(map[string]any)
	second := map[string]any{"username": "second-login", "password": "second-secret", "name": "node1", "host": "host1", "type": "kvm", "location": "CN"}
	doc["servers"] = []any{first, second}
	app := newTestApp(t, doc)
	ids := func(app *App) []string {
		t.Helper()
		var ids []string
		for _, value := range app.SnapshotStats()["servers"].([]any) {
			row := value.(map[string]any)
			id, ok := row["node_id"].(string)
			if !ok || id == "" || row["username"] != nil || row["password"] != nil {
				t.Fatal("public snapshot must contain an opaque ID and omit login fields")
			}
			ids = append(ids, id)
		}
		return ids
	}
	before := ids(app)
	if before[0] == before[1] {
		t.Fatal("two nodes with identical public labels have the same ID")
	}
	public, err := json.Marshal(app.SnapshotStats())
	if err != nil {
		t.Fatal(err)
	}
	for _, private := range []string{"s01", "secret", "second-login", "second-secret", trafficNodeID("s01"), trafficNodeID("second-login")} {
		if strings.Contains(string(public), strconv.Quote(private)) {
			t.Fatal("public snapshot exposed a login, password or private state key")
		}
	}
	doc["servers"] = []any{second, first}
	if _, err := app.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	if reordered := ids(app); reordered[0] != before[1] || reordered[1] != before[0] {
		t.Fatal("IDs changed after reordering")
	}
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if restored := ids(restarted); restored[0] != before[1] || restored[1] != before[0] {
		t.Fatal("persisted IDs were not restored")
	}
	doc["servers"] = []any{first}
	if _, err := restarted.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	doc["servers"] = []any{first, second}
	if _, err := restarted.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	if recreated := ids(restarted); recreated[1] == before[1] || recreated[0] != before[0] {
		t.Fatal("removal and recreation should replace only the removed ID")
	}
}

func TestLegacySnapshotWithoutPublicID(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	if err := writeStatsFile(app.opts.StatsPath, map[string]any{
		"node_state": map[string]any{trafficNodeID("s01"): map[string]any{"in": trafficCounter{Last: 123}}},
	}); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	node := restarted.nodes["s01"]
	if node.PublicID == "" || node.TrafficIn.Last != 123 {
		t.Fatal("old snapshots should restore traffic and retain a freshly generated public ID")
	}
}

func TestLegacyTrafficSkipsAmbiguousLabels(t *testing.T) {
	for _, duplicate := range []string{"saved", "configured"} {
		t.Run(duplicate, func(t *testing.T) {
			doc := minimalTestConfig()
			if duplicate == "configured" {
				doc["servers"] = append(doc["servers"].([]any), map[string]any{
					"username": "s02", "name": "node1", "type": "kvm", "host": "host1", "location": "CN", "password": "secret",
				})
			}
			app := newTestApp(t, doc)
			row := map[string]any{"name": "node1", "type": "kvm", "host": "host1", "location": "CN", "last_network_in": 100, "network_in": 900}
			rows := []any{row}
			if duplicate == "saved" {
				rows = append(rows, row)
			}
			if err := writeStatsFile(app.opts.StatsPath, map[string]any{"servers": rows}); err != nil {
				t.Fatal(err)
			}
			app.restorePersistentState()
			for username, node := range app.nodes {
				if node.TrafficIn != (trafficCounter{}) {
					t.Fatalf("%s inherited an ambiguous old record: %+v", username, node.TrafficIn)
				}
			}
		})
	}
}

func TestLegacyTrafficPeriodUsesSavedTimestamp(t *testing.T) {
	for _, scenario := range []string{"current", "previous", "undated"} {
		t.Run(scenario, func(t *testing.T) {
			app := newTestApp(t, minimalTestConfig())
			at := time.Now()
			if scenario == "previous" {
				at = at.AddDate(0, 0, -40)
			}
			saved := map[string]any{"servers": []any{map[string]any{
				"name": "node1", "type": "kvm", "host": "host1", "location": "CN",
				"last_network_in": 100, "last_network_out": 0, "network_out": 500,
			}}}
			if scenario != "undated" {
				saved["updated"] = strconv.FormatInt(at.Unix(), 10)
			}
			if err := writeStatsFile(app.opts.StatsPath, saved); err != nil {
				t.Fatal(err)
			}
			app.restorePersistentState()
			id, _, err := app.connectAgent("s01", "secret", nil, 4)
			if err != nil {
				t.Fatal(err)
			}
			app.updateAgent("s01", id, AgentStats{NetworkIn: 950, NetworkOut: 2000})
			got := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
			wantIn, wantOut := int64(950), int64(500)
			if scenario != "previous" {
				wantIn, wantOut = 100, 0
			} else if got["traffic_needs_review"] != true {
				t.Fatal("a legacy row missing the last inbound reading requires review")
			}
			if got["last_network_in"] != wantIn || got["last_network_out"] != wantOut {
				t.Fatalf("expected migrated baseline %d/%d, got %#v", wantIn, wantOut, got)
			}
		})
	}
}

func TestLegacyBillingReadingsPersistUntilNextReport(t *testing.T) {
	at := time.Now().AddDate(0, 0, -40)
	public := func(online bool, in, lastIn, out, lastOut any) map[string]any {
		return map[string]any{"updated": at.Unix(), "servers": []any{map[string]any{
			"name": "node1", "type": "kvm", "host": "host1", "location": "CN",
			"online4": online, "network_in": in, "last_network_in": lastIn,
			"network_out": out, "last_network_out": lastOut,
		}}}
	}
	// An older migration stored a real reading and an opening offset identically.
	private := map[string]any{"node_state": map[string]any{trafficNodeID("s01"): map[string]any{
		"in": map[string]any{"last": 100, "used": 0, "period": trafficPeriodStart(at, 1)},
	}}}
	for _, tt := range []struct {
		name                string
		snapshot            map[string]any
		wantIn, wantOut     int64
		reviewIn, reviewOut bool
	}{
		{"online-zero-and-null", public(true, 0, 0, nil, 150), 900, 0, false, true},
		{"offline-placeholders", public(false, 0, 0, 0, 150), 0, 0, false, true},
		{"unattributed-private-last", private, 0, 0, true, false},
		{"observed-public-last-equals-offset", public(true, 100, 100, 150, 150), 800, 600, false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			app := newTestApp(t, minimalTestConfig())
			if err := writeStatsFile(app.opts.StatsPath, tt.snapshot); err != nil {
				t.Fatal(err)
			}
			app.restorePersistentState()
			app.Close() // Save in the current format before any agent reconnects.
			restarted, err := NewApp(app.opts)
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			id, _, apiErr := restarted.connectAgent("s01", "secret", nil, 4)
			if apiErr != nil {
				t.Fatal(apiErr)
			}
			restarted.updateAgent("s01", id, AgentStats{NetworkIn: 900, NetworkOut: 750})
			node := restarted.nodes["s01"]
			if node.TrafficIn.Used != tt.wantIn || node.TrafficOut.Used != tt.wantOut ||
				node.TrafficIn.NeedsReview != tt.reviewIn || node.TrafficOut.NeedsReview != tt.reviewOut {
				t.Fatalf("after restart: in=%+v out=%+v", node.TrafficIn, node.TrafficOut)
			}
			restarted.updateAgent("s01", id, AgentStats{NetworkIn: 920, NetworkOut: 760})
			if node.TrafficIn.Used != tt.wantIn+20 || node.TrafficOut.Used != tt.wantOut+10 {
				t.Fatalf("subsequent increments: in=%+v out=%+v", node.TrafficIn, node.TrafficOut)
			}
		})
	}
}

func TestDisconnectPreservesOfflineDisplayMetadata(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()

	app.nodeMu.Lock()
	node := app.nodes["s01"]
	node.Connected = true
	node.Connection = server
	node.ConnectionID = 42
	node.HasUpdate = true
	node.Stats = AgentStats{OS: "linux", CPUModel: "Test CPU"}
	app.nodeMu.Unlock()

	app.disconnectAgent("s01", server, 42)
	serverStats := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	if serverStats["online4"] != false || serverStats["online6"] != false {
		t.Fatalf("disconnected node remained online: %#v", serverStats)
	}
	if serverStats["os"] != "linux" || serverStats["cpu_model"] != "Test CPU" {
		t.Fatalf("offline display metadata was discarded: %#v", serverStats)
	}
}

func TestStatsPersistenceUsesLiveMemoryBetweenFlushes(t *testing.T) {
	if statsFlushInterval != time.Minute {
		t.Fatalf("unexpected stats flush interval: %s", statsFlushInterval)
	}

	app := newTestApp(t, minimalTestConfig())
	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	initialInfo, err := os.Stat(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}

	app.nodeMu.Lock()
	node := app.nodes["s01"]
	node.Connected = true
	node.ConnectionID = 7
	app.nodeMu.Unlock()
	if !app.updateAgent("s01", 7, AgentStats{CPU: 42, NetworkIn: 1000, NetworkOut: 2000}) {
		t.Fatal("agent update was rejected")
	}

	live := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	if live["cpu"] != 42 {
		t.Fatalf("live snapshot was not updated: %#v", live)
	}
	beforeFlushInfo, err := os.Stat(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(initialInfo, beforeFlushInfo) {
		t.Fatal("reading the live snapshot unexpectedly rewrote stats.json")
	}
	if _, exists := readPersistedServer(t, app)["cpu"]; exists {
		t.Fatal("agent update reached disk before the next persistence run")
	}

	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	afterFlushInfo, err := os.Stat(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(beforeFlushInfo, afterFlushInfo) {
		t.Fatal("updated stats were not persisted")
	}
	if cpu := readPersistedServer(t, app)["cpu"]; cpu != float64(42) {
		t.Fatalf("unexpected persisted CPU value: %#v", cpu)
	}

	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	cleanInfo, err := os.Stat(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(afterFlushInfo, cleanInfo) {
		t.Fatal("fixed-interval persistence unexpectedly skipped a write")
	}
}

func TestReloadNoticeIsIndependentFromPersistence(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	app.reloadPending.Store(true)
	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(app.opts.StatsPath)
	if err != nil {
		t.Fatal(err)
	}
	var persisted map[string]any
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	if _, exists := persisted["reload"]; exists {
		t.Fatal("reload notice must not be persisted to stats.json")
	}
	if reloaded, _ := app.SnapshotStats()["reload"].(bool); !reloaded {
		t.Fatal("pending reload notice was not returned by the live endpoint")
	}
	if _, exists := app.SnapshotStats()["reload"]; exists {
		t.Fatal("reload notice was returned more than once")
	}
}

func TestResetTrafficPersistsImmediately(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	app.nodeMu.Lock()
	node := app.nodes["s01"]
	node.Connected = true
	node.ConnectionID = 7
	app.nodeMu.Unlock()
	app.updateAgent("s01", 7, AgentStats{NetworkIn: 1234, NetworkOut: 5678})

	if _, apiErr := app.resetTraffic("s01", ""); apiErr != nil {
		t.Fatal(apiErr)
	}
	persisted := readPersistedServer(t, app)
	if persisted["last_network_in"] != float64(1234) || persisted["last_network_out"] != float64(5678) {
		t.Fatalf("traffic reset was not persisted immediately: %#v", persisted)
	}
}
