package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestOfflineWatchdogGraceSurvivesReload(t *testing.T) {
	for _, scenario := range []string{"pending", "online", "reconnected", "second-drop", "disabled", "restart", "restart-rejoined"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				doc := minimalTestConfig()
				doc["watchdog"] = []any{map[string]any{"name": "offline", "rule": "online4=0&online6=0", "interval": 3600}}
				a := newTestApp(t, doc)
				connect := func() uint64 {
					id, _, err := a.connectAgent("s01", "secret", nil, 4)
					if err != nil {
						t.Fatal(err)
					}
					a.updateAgent("s01", id, AgentStats{CPU: 1})
					return id
				}
				id := connect()
				if scenario != "online" {
					a.disconnectAgent("s01", nil, id)
				}
				time.Sleep(10 * time.Second)
				if scenario == "restart" || scenario == "restart-rejoined" {
					opts := a.opts
					a.Close()
					var err error
					a, err = NewApp(opts)
					if err != nil {
						t.Fatal(err)
					}
					defer a.Close()
				} else {
					if scenario == "disabled" {
						doc["servers"].([]any)[0].(map[string]any)["disabled"] = true
					}
					if _, err := a.replaceConfig(doc, ""); err != nil {
						t.Fatal(err)
					}
				}
				if scenario == "reconnected" || scenario == "restart-rejoined" || scenario == "second-drop" {
					id = connect()
				}
				if scenario == "second-drop" {
					time.Sleep(5 * time.Second)
					a.disconnectAgent("s01", nil, id)
				}
				remaining := 15 * time.Second
				if scenario == "online" || scenario == "restart" || scenario == "restart-rejoined" || scenario == "second-drop" {
					remaining = offlineGrace
				}
				time.Sleep(remaining - time.Second)
				synctest.Wait()
				fired := func() bool {
					a.nodeMu.RLock()
					defer a.nodeMu.RUnlock()
					return len(a.nodes["s01"].AlarmLast) != 0
				}
				if fired() {
					t.Fatal("fired before the reconnect deadline")
				}
				time.Sleep(time.Second)
				synctest.Wait()
				if want := scenario != "disabled" && scenario != "reconnected" && scenario != "restart-rejoined"; fired() != want {
					t.Fatalf("offline rule fired=%t, want %t", fired(), want)
				}
			})
		})
	}
}

func TestWatchdogCooldownSurvivesReorderAndRestart(t *testing.T) {
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer endpoint.Close()
	doc := minimalTestConfig()
	cpu := map[string]any{"name": "cpu", "rule": "cpu>70", "interval": 3600, "callback": endpoint.URL + "?m="}
	never := map[string]any{"name": "other", "rule": "cpu>100", "interval": 1}
	doc["watchdog"] = []any{cpu}
	a := newTestApp(t, doc)
	report := func() {
		id, _, err := a.connectAgent("s01", "secret", nil, 4)
		if err != nil {
			t.Fatal(err)
		}
		a.updateAgent("s01", id, AgentStats{CPU: 90})
	}
	report()
	eventually(t, time.Second, func() bool { return calls.Load() == 1 })
	key := a.runtime.Watchdogs[0].Key
	first := a.nodes["s01"].AlarmLast[key]
	data, readErr := os.ReadFile(a.opts.StatsPath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	var saved struct {
		Nodes map[string]persistedNode `json:"node_state"`
	}
	if err := json.Unmarshal(data, &saved); err != nil || !saved.Nodes[trafficNodeID("s01")].AlarmLast[key].Equal(first) {
		t.Fatalf("notification was delivered without its durable cooldown: %v", err)
	}
	doc["watchdog"] = []any{never, cpu}
	if _, err := a.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	report()
	if a.runtime.Watchdogs[1].Key != key || !a.nodes["s01"].AlarmLast[key].Equal(first) {
		t.Fatal("reorder reset the existing rule's cooldown")
	}
	// Read the durable snapshot before graceful shutdown or a periodic flush.
	restarted, err := NewApp(a.opts)
	if err != nil {
		t.Fatal(err)
	}
	a.Close()
	a = restarted
	defer a.Close()
	report()
	if !a.nodes["s01"].AlarmLast[key].Equal(first) || calls.Load() != 1 {
		t.Fatal("restart lost a previously sent notification's cooldown")
	}
	cpu["rule"] = "cpu>60"
	if _, err := a.replaceConfig(doc, ""); err != nil {
		t.Fatal(err)
	}
	report()
	eventually(t, time.Second, func() bool { return calls.Load() == 2 })
	if _, stale := a.nodes["s01"].AlarmLast[key]; stale {
		t.Fatal("removed rule retained its cooldown")
	}
}

func TestWatchdogCooldownSurvivesAddingAndRemovingSimilarRule(t *testing.T) {
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer endpoint.Close()
	rule := func(interval int) map[string]any {
		return map[string]any{"name": "cpu", "rule": "cpu>70", "interval": interval, "callback": endpoint.URL + "?m="}
	}
	doc := minimalTestConfig()
	doc["watchdog"] = []any{rule(3600)}
	a := newTestApp(t, doc)
	report := func() {
		id, _, err := a.connectAgent("s01", "secret", nil, 4)
		if err != nil {
			t.Fatal(err)
		}
		a.updateAgent("s01", id, AgentStats{CPU: 90})
	}
	report()
	eventually(t, time.Second, func() bool { return calls.Load() == 1 })
	key := a.runtime.Watchdogs[0].Key
	first := a.nodes["s01"].AlarmLast[key]
	for _, additions := range [][]any{{rule(60), rule(3600)}, {rule(3600)}, {rule(900)}} {
		doc["watchdog"] = additions
		if _, err := a.replaceConfig(doc, ""); err != nil {
			t.Fatal(err)
		}
		report()
		current := a.runtime.Watchdogs[len(additions)-1].Key
		if !a.nodes["s01"].AlarmLast[current].Equal(first) {
			t.Fatalf("existing rule lost cooldown for %v", additions)
		}
		eventually(t, time.Second, func() bool { return calls.Load() == 2 })
	}
}

func TestLegacySingletonWatchdogCooldown(t *testing.T) {
	doc := minimalTestConfig()
	doc["watchdog"] = []any{map[string]any{"name": "cpu", "rule": "cpu>70", "interval": 3600}}
	a := newTestApp(t, doc)
	compiled, err := compileWatchdog(a.runtime.Watchdogs[0].WatchdogConfig)
	if err != nil {
		t.Fatal(err)
	}
	last := time.Now().Truncate(time.Second)
	old := persistedNode{AlarmLast: map[string]time.Time{compiled.Key: last}}
	if err := writeStatsFile(a.opts.StatsPath, map[string]any{"node_state": map[string]persistedNode{trafficNodeID("s01"): old}}); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewApp(a.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if got := restarted.nodes["s01"].AlarmLast[restarted.runtime.Watchdogs[0].Key]; !got.Equal(last) {
		t.Fatalf("legacy cooldown = %v, want %v", got, last)
	}
}
