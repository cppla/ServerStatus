package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func seedLedger(t *testing.T, app *App) string {
	t.Helper()
	id, _, err := app.connectAgent("s01", "secret", nil, 4)
	if err != nil {
		t.Fatal(err)
	}
	for _, update := range []AgentStats{{Uptime: 100, NetworkIn: 100, NetworkOut: 200}, {Uptime: 101, NetworkIn: 600, NetworkOut: 900}} {
		if !app.updateAgent("s01", id, update) {
			t.Fatal("agent update rejected")
		}
	}
	if err := app.PersistStats(); err != nil {
		t.Fatal(err)
	}
	return app.nodes["s01"].PublicID
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestBillingDaySurvivesEdits(t *testing.T) {
	for _, route := range []string{"/api/servers/s01", "/api/config"} {
		t.Run(route, func(t *testing.T) {
			doc := minimalTestConfig()
			doc["servers"].([]any)[0].(map[string]any)["monthstart"] = 28
			app := newTestApp(t, doc)
			nodeID := seedLedger(t, app)
			handler := app.router()
			for _, day := range []any{"omitted", nil, "", 1} {
				doc = app.ConfigSnapshot()
				item := doc["servers"].([]any)[0].(map[string]any)
				item["name"] = "changed label"
				item["monthstart"] = day
				if day == "omitted" {
					delete(item, "monthstart")
				}
				var body any = item
				if route == "/api/config" {
					body = doc
				}
				data, err := json.Marshal(body)
				if err != nil {
					t.Fatal(err)
				}
				resp := performRequest(handler, http.MethodPut, route, string(data), "test-token")
				if resp.Code != 200 {
					t.Fatal(resp.Body.String())
				}
				want := 28
				if day == 1 {
					want = 1
				}
				_, stored, err := readConfig(app.opts.ConfigPath)
				if err != nil || stored.Servers[0].MonthStart != want || app.nodes["s01"].Config.MonthStart != want ||
					app.nodes["s01"].PublicID != nodeID {
					t.Fatalf("billing day %v: got %+v, err=%v", day, stored.Servers, err)
				}
				if want == 28 {
					checkInterfaceUsage(t, app, 500, 700, false)
				}
			}
		})
	}
}

func TestReplacementRequiresCompleteDocument(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	id := seedLedger(t, app)
	router := app.router()
	oldConfig, oldStats := mustRead(t, app.opts.ConfigPath), mustRead(t, app.opts.StatsPath)
	rev := app.versionedConfig().revision
	bad := []string{"{}", "null", `{"server":[]}`, performRequest(router, "GET", "/api/config", "", "test-token").Body.String()}
	for _, field := range []string{"servers", "monitors", "sslcerts", "watchdog"} {
		for _, omit := range []bool{false, true} {
			doc := app.ConfigSnapshot()
			doc[field] = nil
			if omit {
				delete(doc, field)
			}
			buf, _ := json.Marshal(doc)
			bad = append(bad, string(buf))
		}
	}
	for _, body := range bad {
		got := performRequest(router, "PUT", "/api/config", body, "test-token")
		if got.Code != http.StatusBadRequest {
			t.Errorf("malformed document returned %d: %s", got.Code, body)
		}
		if !bytes.Equal(oldStats, mustRead(t, app.opts.StatsPath)) || !bytes.Equal(oldConfig, mustRead(t, app.opts.ConfigPath)) ||
			app.versionedConfig().revision != rev || !app.nodes["s01"].Connected {
			t.Fatal("invalid replacement changed disk, revision or connection")
		}
	}
	if files, _ := filepath.Glob(app.opts.ConfigPath + ".bak-*"); len(files) > 0 {
		t.Fatal("created a backup for an invalid edit")
	}
	got := performRequest(router, "PUT", "/api/config", string(oldConfig), "test-token")
	if got.Code != 200 || app.nodes["s01"].PublicID != id {
		t.Fatal(got.Body.String())
	}
	checkInterfaceUsage(t, app, 500, 700, false)
}

func TestMissingServerListCannotEraseLedgerOnReloadOrStartup(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	id := seedLedger(t, app)
	stats := mustRead(t, app.opts.StatsPath)
	r := app.router()
	envelope := performRequest(r, "GET", "/api/config", "", "test-token").Body.String()
	for _, body := range []string{`{}`, `{"server":[]}`, `{"servers":null}`, envelope} {
		if err := os.WriteFile(app.opts.ConfigPath, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		for _, endpoint := range []string{"/api/reload", "/api/restart"} {
			result := performRequest(r, "POST", endpoint, "", "test-token")
			if result.Code != 400 || !app.nodes["s01"].Connected || app.nodes["s01"].PublicID != id {
				t.Fatalf("bad config at %s changed state: %d", endpoint, result.Code)
			}
		}
		if _, err := NewApp(app.opts); err == nil {
			t.Fatal("accepted a config without a server list on startup")
		}
		if !bytes.Equal(stats, mustRead(t, app.opts.StatsPath)) {
			t.Fatal("bad config modified the ledger file")
		}
	}
	// Old files can still omit all three monitoring collections.
	if err := writeConfig(app.opts.ConfigPath, ConfigDocument{"servers": app.ConfigSnapshot()["servers"]}); err != nil {
		t.Fatal(err)
	}
	if err := app.ReloadConfig(); err != nil {
		t.Fatal(err)
	}
	checkInterfaceUsage(t, app, 500, 700, false)
	if app.nodes["s01"].PublicID != id {
		t.Fatal("loading the legacy file changed the public ID")
	}
}

func TestMembershipChangesFailBeforeCommitWhenLedgerCannotBeWritten(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	id := seedLedger(t, app)
	before := mustRead(t, app.opts.ConfigPath)
	stats := app.opts.StatsPath
	app.opts.StatsPath = filepath.Join(app.opts.ConfigPath, "cannot-create", "stats.json")
	defer func() { app.opts.StatsPath = stats }()
	other := minimalTestConfig()["servers"].([]any)[0].(map[string]any)
	other["username"] = "other"
	body, _ := json.Marshal(other)
	router := app.router()
	for _, req := range []struct{ method, path, body string }{
		{"DELETE", "/api/servers/s01", ""},
		{"POST", "/api/servers", string(body)},
		{"PUT", "/api/servers/s01", string(body)},
	} {
		reply := performRequest(router, req.method, req.path, req.body, "test-token")
		if reply.Code != 500 || !bytes.Equal(before, mustRead(t, app.opts.ConfigPath)) || !app.nodes["s01"].Connected || app.nodes["s01"].PublicID != id {
			t.Fatalf("%s returned %d: %s", req.method, reply.Code, reply.Body)
		}
		checkInterfaceUsage(t, app, 500, 700, false)
	}
}

func TestNewInstanceRejectsStaleLedgerAndSurvivesEdits(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	router := app.router()
	request := func(method, path, body string, code int) {
		t.Helper()
		reply := performRequest(router, method, path, body, "test-token")
		if reply.Code != code {
			t.Fatalf("%s %s: %d %s", method, path, reply.Code, reply.Body)
		}
	}
	original := seedLedger(t, app)
	stale := mustRead(t, app.opts.StatsPath)
	raw, _ := json.Marshal(minimalTestConfig()["servers"].([]any)[0])
	request("DELETE", "/api/servers/s01", "", 200)
	request("POST", "/api/servers", string(raw), 201)
	instance := app.nodes["s01"].Config.TrafficInstance
	if instance == "" || app.nodes["s01"].PublicID == original {
		t.Fatal("new login reused the old identity")
	}
	// Legacy clients omit the service-owned field when editing.
	request("PUT", "/api/servers/s01", string(raw), 200)
	if app.nodes["s01"].Config.TrafficInstance != instance {
		t.Fatal("edit dropped identity")
	}
	// Simulate an old primary file left on disk after configuration commit.
	if err := os.WriteFile(app.opts.StatsPath, stale, 0600); err != nil {
		t.Fatal(err)
	}
	next, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(next.Close)
	if next.nodes["s01"].PublicID == original {
		t.Fatal("inherited stale public ID")
	}
	checkInterfaceUsage(t, next, 0, 0, false)
	current := seedLedger(t, next)
	final, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(final.Close)
	if final.nodes["s01"].PublicID != current {
		t.Fatal("new public ID not restored")
	}
	checkInterfaceUsage(t, final, 500, 700, false)
	public, _ := json.Marshal(final.SnapshotStats())
	if bytes.Contains(public, []byte(instance)) {
		t.Fatal("private identity leaked into public stats")
	}
	// Reusing the entire old record, including its service-owned field, must
	// not resurrect that ledger.
	record, _ := json.Marshal(final.ConfigSnapshot()["servers"].([]any)[0])
	router = final.router()
	request("DELETE", "/api/servers/s01", "", 200)
	request("POST", "/api/servers", string(record), 201)
	if final.nodes["s01"].Config.TrafficInstance == instance {
		t.Fatal("accepted a recycled instance")
	}
}

func TestUsernamesAndLegacyEncodedPath(t *testing.T) {
	for _, u := range []string{"hk/01", "hk:01", "hk+01", "节点一", "rate%2Fcheck"} {
		t.Run(u, func(t *testing.T) {
			base := minimalTestConfig()
			app := newTestApp(t, base)
			n := base["servers"].([]any)[0].(map[string]any)
			n["username"] = u
			body, _ := json.Marshal(n)
			r := app.router()
			add := performRequest(r, "POST", "/api/servers", string(body), "test-token")
			if strings.ContainsAny(u, ":/") {
				if add.Code != 400 {
					t.Fatalf("accepted invalid login: %d", add.Code)
				}
				// Start with an old config that would no longer be accepted as a new login.
				app = newTestApp(t, base)
				r = app.router()
				if err := app.ReloadConfig(); err != nil {
					t.Fatal(err)
				}
			} else if add.Code != 201 {
				t.Fatal(add.Body.String())
			}
			path := "/api/servers/" + url.PathEscape(u)
			if reset := performRequest(r, "POST", path+"/reset-traffic", "", "test-token"); reset.Code != 409 {
				t.Fatalf("expected offline login, got %d", reset.Code)
			}
			n["username"] = "renamed"
			update, _ := json.Marshal(n)
			if reply := performRequest(r, "PUT", path, string(update), "test-token"); reply.Code != 200 || app.nodes["renamed"] == nil {
				t.Fatalf("rename failed: %d %s", reply.Code, reply.Body)
			}
		})
	}
}

func TestResetReportsOnlyActualDirections(t *testing.T) {
	for _, rx := range []bool{true, false} {
		app := newTestApp(t, minimalTestConfig())
		seedLedger(t, app)
		in, out := int64(600), int64(-1)
		wantIn, wantOut := int64(0), int64(700)
		if !rx {
			in, out = -1, 900
			wantIn, wantOut = 500, 0
		}
		app.updateAgent("s01", app.nodes["s01"].ConnectionID, AgentStats{Uptime: 102, NetworkIn: in, NetworkOut: out})
		v, err := app.resetTraffic("s01", "")
		if err != nil {
			t.Fatal(err)
		}
		stats := v["stats"].(map[string]any)
		if stats["reset_in"] != rx || stats["reset_out"] == rx || stats["month_in_after"] != wantIn || stats["month_out_after"] != wantOut {
			t.Fatalf("incorrect reset status: %#v", stats)
		}
		checkInterfaceUsage(t, app, wantIn, wantOut, false)
	}
}
