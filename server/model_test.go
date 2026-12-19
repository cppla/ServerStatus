package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/expr-lang/expr"
)

func TestNormalizeConfigPreservesCompatibility(t *testing.T) {
	doc := minimalTestConfig()
	doc["future"] = map[string]any{"enabled": true}
	doc["watchdog"] = []any{
		map[string]any{"name": "legacy", "rule": "cpu>90&load_1>5&username!='s01'", "interval": "600", "callback": nil},
		map[string]any{"name": "type", "rule": "tcp_count>600&type='Oracle'", "interval": 60},
	}
	doc["servers"].([]any)[0].(map[string]any)["future_field"] = "kept"

	normalized, runtime, apiErr := normalizeConfig(doc)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	if len(runtime.Watchdogs) != 2 || runtime.Watchdogs[0].Program.Source().String() != "cpu>90&&load_1>5&&username!='s01'" {
		t.Fatalf("legacy rules were not normalized: %#v", runtime.Watchdogs)
	}
	server := normalized["servers"].([]any)[0].(map[string]any)
	if server["future_field"] != "kept" || normalized["future"] == nil {
		t.Fatal("unknown config fields were discarded")
	}
	if server["monthstart"] != json.Number("1") && server["monthstart"] != 1 {
		t.Fatalf("monthstart not normalized: %#v", server["monthstart"])
	}
}

func TestWatchdogLegacyRulesEvaluate(t *testing.T) {
	rules := []string{
		"online4=0&online6=0",
		"(memory_used/memory_total)*100>90&memory_total>1048576",
		"tcp_count>600&type='Oracle'",
		"(network_out-last_network_out)/1024/1024/1024>18&(username='aliyun1'|username='aliyun2')",
	}
	for _, rule := range rules {
		compiled, err := compileWatchdog(WatchdogConfig{Name: "test", Rule: rule, Interval: 1})
		if err != nil {
			t.Fatalf("rule %q: %v", rule, err)
		}
		environment := watchdogEnvironment(ServerConfig{Username: "aliyun1", Type: "Oracle"}, AgentStats{MemoryTotal: 2_000_000, MemoryUsed: 1_900_000, TCPCount: 700, NetworkOut: 30 << 30}, false, false, 0, 0)
		if _, err := expr.Run(compiled.Program, environment); err != nil {
			t.Fatalf("run %q: %v", rule, err)
		}
	}
}

func TestWatchdogLegacyEscapes(t *testing.T) {
	for _, name := range []string{`abc\`, `abc\\`, `a\"|b=1&d\`, `上海"机房&x|y=1`} {
		for _, op := range []string{"&", "|", "&&", "||"} {
			rule := fmt.Sprintf("name=%q%scpu>10", name, op)
			compiled, err := compileWatchdog(WatchdogConfig{Rule: rule})
			if err != nil {
				t.Fatalf("%s: %v", rule, err)
			}
			for _, same := range []bool{false, true} {
				env := WatchdogEnvironment{Name: name}
				if !same {
					env.Name = "other"
				}
				if op[0] == '&' {
					env.CPU = 20
				}
				got, err := expr.Run(compiled.Program, env)
				if err != nil || got != same {
					t.Fatalf("%s, same=%t: %v, %v", rule, same, got, err)
				}
			}
		}
	}
	if got := normalizeLegacyExpression(`name='a\'&|=\\'&cpu>10`); got != `name=='a\'&|=\\'&&cpu>10` {
		t.Fatalf("single-quoted escapes: %s", got)
	}
}

func TestDuplicateMonitorDisplayNamesPreserveConfiguredNamesAndTargets(t *testing.T) {
	names := []string{"web", "web", "web (2)", "web", "web (2)", "独立"}
	want := []string{"web", "web (3)", "web (2)", "web (4)", "web (2) (2)", "独立"}
	doc := minimalTestConfig()
	var monitors []any
	for i, name := range names {
		monitors = append(monitors, map[string]any{"name": name, "host": fmt.Sprintf("http://localhost:%d", 8000+i), "type": "http"})
	}
	doc["monitors"] = monitors
	normalized, runtime, apiErr := normalizeConfig(doc)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	if len(runtime.Monitors) != len(names) {
		t.Fatalf("got %d monitors, want %d", len(runtime.Monitors), len(names))
	}
	for i, monitor := range runtime.Monitors {
		item := normalized["monitors"].([]any)[i].(map[string]any)
		if monitor.Name != want[i] || item["name"] != names[i] || monitor.Host != item["host"] {
			t.Fatalf("monitor %d: configured %#v, runtime %#v", i, item, monitor)
		}
	}
}

func TestConfigValidationErrors(t *testing.T) {
	doc := minimalTestConfig()
	doc["servers"] = append(doc["servers"].([]any), doc["servers"].([]any)[0])
	_, _, apiErr := normalizeConfig(doc)
	if apiErr == nil || apiErr.Status != 409 {
		t.Fatalf("expected duplicate username error, got %#v", apiErr)
	}

	if _, err := decodeDocument([]byte(`{"servers":[]} {"servers":[]}`)); err == nil || !strings.Contains(err.Error(), "more than one") {
		t.Fatalf("expected trailing JSON error, got %v", err)
	}
}

func TestMonitorTargetFormats(t *testing.T) {
	for _, tc := range []struct {
		kind, target, field string
	}{
		{"tcp", "example.org:1", ""}, {"tcp", "127.0.0.1:65535", ""},
		{"tcp", "TCP://[::1]:443/", ""}, {"tcp", "::1:443", ""},
		{"http", "localhost/health", ""}, {"https", "[::1]:8443/status", ""},
		{"https", "https://user:pass@example.org/a?b=c#d", ""},
		{"htps", "example.org", "type"}, {"http", "/path", "host"},
		{"tcp", "127.0.0.1", "host"}, {"tcp", ":80", "host"}, {"tcp", "127.0.0.1:0", "host"},
		{"tcp", "127.0.0.1:65536", "host"}, {"http", "http://example.test:65536", "host"},
		{"https", "https://[::1", "host"}, {"https", "example.test:abc", "host"},
	} {
		t.Run(tc.kind+" "+tc.target, func(t *testing.T) {
			if field, message := monitorTargetError(tc.kind, tc.target); field != tc.field {
				t.Fatalf("got error field %q, want %q: %s", field, tc.field, message)
			}
		})
	}
}

func TestFormattingHelpers(t *testing.T) {
	if got := formatUptime(90061); got != "1 天" {
		t.Fatalf("formatUptime=%q", got)
	}
	if got := formatUptime(3661); got != "01:01:01" {
		t.Fatalf("formatUptime=%q", got)
	}
	if got, err := certificateHost("https://example.com/path"); err != nil || got != "example.com" {
		t.Fatalf("certificateHost=%q", got)
	}
	if got := secondsDuration(0); got != time.Second {
		t.Fatalf("secondsDuration(0)=%s", got)
	}
	if got := secondsDuration(int(^uint(0) >> 1)); got < 365*24*time.Hour {
		t.Fatalf("large interval overflowed or was truncated: %s", got)
	}
}
