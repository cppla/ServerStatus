package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/netip"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/expr-lang/expr/vm"
)

const maxRequestBody = 1 << 20

type ConfigDocument map[string]any

type ServerConfig struct {
	Username   string `json:"username"`
	Name       string `json:"name"`
	Type       string `json:"type"`
	Host       string `json:"host"`
	Location   string `json:"location"`
	Password   string `json:"password"`
	MonthStart int    `json:"monthstart"`
	Disabled   bool   `json:"disabled,omitempty"`
	// Empty on pre-existing nodes. Only a new login gets a new ledger identity.
	TrafficInstance string `json:"traffic_instance,omitempty"`
}

type MonitorConfig struct {
	Name     string `json:"name"`
	Host     string `json:"host"`
	Interval int    `json:"interval"`
	Type     string `json:"type"`
}

type SSLCertConfig struct {
	Name      string `json:"name"`
	Domain    string `json:"domain"`
	Port      int    `json:"port"`
	Interval  int    `json:"interval"`
	Callback  string `json:"callback"`
	jobSuffix string
}

type WatchdogConfig struct {
	Name     string `json:"name"`
	Rule     string `json:"rule"`
	Interval int    `json:"interval"`
	Callback string `json:"callback"`
}

type CompiledWatchdog struct {
	WatchdogConfig
	Key     string
	Program *vm.Program
}

type RuntimeConfig struct {
	Servers   []ServerConfig
	Monitors  []MonitorConfig
	SSLCerts  []SSLCertConfig
	Watchdogs []CompiledWatchdog
}

type AgentStats struct {
	missingMetrics []string
	Uptime         int64       `json:"uptime"`
	Load1          float64     `json:"load_1"`
	Load5          float64     `json:"load_5"`
	Load15         float64     `json:"load_15"`
	Ping10010      float64     `json:"ping_10010"`
	Ping189        float64     `json:"ping_189"`
	Ping10086      float64     `json:"ping_10086"`
	Time10010      int64       `json:"time_10010"`
	Time189        int64       `json:"time_189"`
	Time10086      int64       `json:"time_10086"`
	TCPCount       int64       `json:"tcp"`
	UDPCount       int64       `json:"udp"`
	ProcessCount   int64       `json:"process"`
	ThreadCount    int64       `json:"thread"`
	NetworkRX      int64       `json:"network_rx"`
	NetworkTX      int64       `json:"network_tx"`
	NetworkIn      int64       `json:"network_in"`
	NetworkOut     int64       `json:"network_out"`
	MemoryTotal    int64       `json:"memory_total"`
	MemoryUsed     int64       `json:"memory_used"`
	SwapTotal      int64       `json:"swap_total"`
	SwapUsed       int64       `json:"swap_used"`
	HDDTotal       int64       `json:"hdd_total"`
	HDDUsed        int64       `json:"hdd_used"`
	HDDIncomplete  bool        `json:"hdd_incomplete,omitempty"`
	IORead         int64       `json:"io_read"`
	IOWrite        int64       `json:"io_write"`
	CPU            float64     `json:"cpu"`
	CPUCores       int64       `json:"cpu_cores"`
	CPUModel       string      `json:"cpu_model"`
	Custom         string      `json:"custom"`
	MonitorResults [][2]string `json:"-"`
	OS             string      `json:"os"`
	Online4        *bool       `json:"online4"`
	Online6        *bool       `json:"online6"`

	TrafficCounters    json.RawMessage `json:"traffic_counters,omitempty"`
	TrafficCheckpoint  json.RawMessage `json:"traffic_checkpoint,omitempty"`
	TrafficRaw         bool            `json:"traffic_raw,omitempty"`
	TrafficExcluded    []string        `json:"traffic_excluded,omitempty"`
	TrafficStandby     json.RawMessage `json:"traffic_standby,omitempty"`
	TrafficExplicit    bool            `json:"traffic_explicit,omitempty"`
	TrafficUnavailable bool            `json:"traffic_unavailable,omitempty"`
	TrafficOverlap     bool            `json:"traffic_overlap,omitempty"`
	TrafficBootID      string          `json:"traffic_boot_id,omitempty"`
}

type APIError struct {
	Status  int
	Message string
	Details any
}

func (e *APIError) Error() string {
	if e.Details != nil {
		return fmt.Sprintf("%s: %v", e.Message, e.Details)
	}
	return e.Message
}

func decodeDocument(data []byte) (ConfigDocument, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var doc ConfigDocument
	if err := decoder.Decode(&doc); err != nil {
		return nil, err
	}
	if doc == nil {
		return nil, fmt.Errorf("config must be a JSON object")
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("config contains more than one JSON value")
	}
	return doc, nil
}

func cloneDocument(doc ConfigDocument) (ConfigDocument, error) {
	data, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	return decodeDocument(data)
}

type collectionSpec struct {
	itemName string
	idField  string
	required []string
	optional []string
	defaults map[string]int
}

var collectionSpecs = map[string]collectionSpec{
	"servers": {
		itemName: "server", idField: "username",
		required: []string{"username", "name", "type", "host", "location", "password"},
		optional: []string{"monthstart", "disabled"},
		defaults: map[string]int{"monthstart": 1},
	},
	"monitors": {
		itemName: "monitor", idField: "name",
		required: []string{"name", "host", "type"},
		optional: []string{"interval"},
		defaults: map[string]int{"interval": 600},
	},
	"sslcerts": {
		itemName: "sslcert", idField: "name",
		required: []string{"name", "domain"},
		optional: []string{"port", "interval", "callback"},
		defaults: map[string]int{"port": 443, "interval": 7200},
	},
	"watchdog": {
		itemName: "watchdog", idField: "name",
		required: []string{"name", "rule"},
		optional: []string{"interval", "callback"},
		defaults: map[string]int{"interval": 600},
	},
}

func normalizeConfig(input ConfigDocument) (ConfigDocument, RuntimeConfig, *APIError) {
	return normalizeConfigWithServers(input, nil)
}

func normalizeConfigWithServers(input ConfigDocument, previous []ServerConfig) (ConfigDocument, RuntimeConfig, *APIError) {
	doc, err := cloneDocument(input)
	if err != nil {
		return nil, RuntimeConfig{}, &APIError{Status: 400, Message: "config must be a JSON object", Details: map[string]any{"error": err.Error()}}
	}

	// Omitting an optional billing day during an API edit must not move an
	// existing ledger into a new period. A new login still defaults to day 1.
	billingDays := make(map[string]int, len(previous))
	for _, server := range previous {
		billingDays[server.Username] = server.MonthStart
	}
	for _, key := range []string{"servers", "monitors", "sslcerts", "watchdog"} {
		spec := collectionSpecs[key]
		raw := doc[key]
		if raw == nil {
			raw = []any{}
		}
		items, ok := raw.([]any)
		if !ok {
			return nil, RuntimeConfig{}, &APIError{Status: 400, Message: key + " must be an array"}
		}
		seen := make(map[string]struct{})
		for index, rawItem := range items {
			item, ok := rawItem.(map[string]any)
			if !ok {
				return nil, RuntimeConfig{}, &APIError{Status: 400, Message: spec.itemName + " must be an object", Details: map[string]any{"index": index}}
			}
			missing := make([]string, 0)
			for _, field := range spec.required {
				text := strings.TrimSpace(anyString(item[field]))
				if text == "" {
					missing = append(missing, field)
				} else {
					item[field] = text
				}
			}
			if len(missing) > 0 {
				return nil, RuntimeConfig{}, &APIError{Status: 400, Message: spec.itemName + " has missing required fields", Details: map[string]any{"missing": missing, "index": index}}
			}

			for field, fallback := range spec.defaults {
				if key == "servers" && field == "monthstart" {
					if day, exists := billingDays[item["username"].(string)]; exists {
						fallback = day
					}
				}
				value, apiErr := normalizeInteger(item[field], field, index, fallback)
				if apiErr != nil {
					return nil, RuntimeConfig{}, apiErr
				}
				switch {
				case key == "servers" && field == "monthstart":
					value = clamp(value, 1, 28)
				case key == "sslcerts" && field == "port":
					value = clamp(value, 1, 65535)
				default:
					if value < 1 {
						value = 1
					}
				}
				item[field] = value
			}

			if key == "servers" {
				if value, exists := item["disabled"]; exists {
					disabled, ok := normalizeBool(value)
					if !ok {
						return nil, RuntimeConfig{}, &APIError{Status: 400, Message: "disabled must be a boolean", Details: map[string]any{"index": index}}
					}
					item["disabled"] = disabled
				}
				username := item["username"].(string)
				if _, duplicate := seen[username]; duplicate {
					return nil, RuntimeConfig{}, &APIError{Status: 409, Message: "duplicate server username", Details: map[string]any{"username": username}}
				}
				seen[username] = struct{}{}
			}
			if key == "sslcerts" || key == "watchdog" {
				item["callback"] = strings.TrimSpace(anyString(item["callback"]))
			}
		}
		doc[key] = items
	}

	runtime, apiErr := buildRuntimeConfig(doc)
	if apiErr != nil {
		return nil, RuntimeConfig{}, apiErr
	}
	return doc, runtime, nil
}

func buildRuntimeConfig(doc ConfigDocument) (RuntimeConfig, *APIError) {
	data, err := json.Marshal(doc)
	if err != nil {
		return RuntimeConfig{}, &APIError{Status: 400, Message: "config could not be encoded", Details: map[string]any{"error": err.Error()}}
	}
	var raw struct {
		Servers   []ServerConfig   `json:"servers"`
		Monitors  []MonitorConfig  `json:"monitors"`
		SSLCerts  []SSLCertConfig  `json:"sslcerts"`
		Watchdogs []WatchdogConfig `json:"watchdog"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return RuntimeConfig{}, &APIError{Status: 400, Message: "config has invalid field types", Details: map[string]any{"error": err.Error()}}
	}
	runtime := RuntimeConfig{Servers: raw.Servers, Monitors: raw.Monitors, SSLCerts: raw.SSLCerts}
	assignMonitorDisplayNames(runtime.Monitors)
	assignCertJobs(runtime.SSLCerts)
	occurrences := make(map[string]int)
	for index, rule := range raw.Watchdogs {
		compiled, err := compileWatchdog(rule)
		if err != nil {
			return RuntimeConfig{}, &APIError{Status: 400, Message: "watchdog rule is invalid", Details: map[string]any{"index": index, "name": rule.Name, "error": err.Error()}}
		}
		// Keep a rule's key independent of how many siblings currently
		// share its name, condition and destination.
		key := fmt.Sprintf("%s:%d", compiled.Key, rule.Interval)
		compiled.Key = fmt.Sprintf("%s:%d", key, occurrences[key])
		occurrences[key]++
		runtime.Watchdogs = append(runtime.Watchdogs, compiled)
	}
	return runtime, nil
}

// Older clients need plain host:port in the handshake, also when the
// configuration uses a tcp:// URL.
func tcpMonitorAddress(target string) string {
	if scheme, address, ok := strings.Cut(target, "://"); ok && strings.EqualFold(scheme, "tcp") {
		return strings.TrimRight(address, "/")
	}
	return target
}

func monitorTargetError(kind, target string) (field, message string) {
	var host, port string
	switch kind {
	case "tcp":
		address := tcpMonitorAddress(target)
		// Both official clients split at the last colon, accepting bare IPv6:port too.
		colon := strings.LastIndexByte(address, ':')
		if colon < 0 {
			return "host", "TCP 监测地址必须包含主机和端口（1–65535）"
		}
		host, port = address[:colon], address[colon+1:]
		// Python parses a TCP port with int(), which allows a leading plus.
		port = strings.TrimPrefix(strings.TrimSpace(port), "+")
	case "http", "https":
		// HTTP(S) probes only connect to the host and port. Ignore credentials,
		// path, query and fragment as the clients do.
		if scheme, rest, ok := strings.Cut(target, "://"); ok {
			if !strings.EqualFold(scheme, "http") && !strings.EqualFold(scheme, "https") {
				return "host", "HTTP 监测地址的协议必须是 http 或 https"
			}
			target = rest
		}
		if end := strings.IndexAny(target, "/?#"); end >= 0 {
			target = target[:end]
		}
		if at := strings.LastIndexByte(target, '@'); at >= 0 {
			target = target[at+1:]
		}
		if strings.HasPrefix(target, "[") {
			end := strings.IndexByte(target, ']')
			if end < 0 || (end+1 < len(target) && target[end+1] != ':') {
				return "host", "监测地址中的 IPv6 主机格式无效"
			}
			host, port = target[:end+1], strings.TrimPrefix(target[end+1:], ":")
		} else {
			host, port, _ = strings.Cut(target, ":")
		}
	default:
		return "type", "监测类型必须是 http、https 或 tcp"
	}
	bracketed := strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]")
	if bracketed {
		host = host[1 : len(host)-1]
	}
	if strings.ContainsAny(host, "[]:") || (bracketed && kind != "tcp") {
		if addr, err := netip.ParseAddr(host); err != nil || !addr.Is6() {
			return "host", "监测地址中的 IPv6 主机格式无效"
		}
	}
	if host == "" || strings.ContainsAny(host, "/?#@") || strings.ContainsFunc(host, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return "host", "监测地址必须包含有效的主机名或 IP"
	}
	if port != "" || kind == "tcp" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return "host", "监测地址的端口必须是 1–65535 的整数"
		}
	}
	return "", ""
}

func validateMonitorEdits(previous, next ConfigDocument) *APIError {
	// Match normalized records, including duplicates, so legacy entries can
	// survive unrelated edits or reordering without permitting new invalid ones.
	existing := make(map[string]int)
	for _, item := range previous["monitors"].([]any) {
		record, _ := json.Marshal(item)
		existing[string(record)]++
	}
	for index, raw := range next["monitors"].([]any) {
		record, _ := json.Marshal(raw)
		if key := string(record); existing[key] > 0 {
			existing[key]--
			continue
		}
		item := raw.(map[string]any)
		if field, message := monitorTargetError(item["type"].(string), item["host"].(string)); field != "" {
			return &APIError{Status: 400, Message: message, Details: map[string]any{"index": index, "field": field}}
		}
	}
	return nil
}

func assignMonitorDisplayNames(monitors []MonitorConfig) {
	// Reserve all configured names first, including explicit names such as "web (2)".
	names := make(map[string]int, len(monitors))
	for _, monitor := range monitors {
		names[monitor.Name] = 0
	}
	for i, monitor := range monitors {
		suffix := names[monitor.Name] + 1
		for suffix > 1 {
			candidate := fmt.Sprintf("%s (%d)", monitor.Name, suffix)
			if _, reserved := names[candidate]; !reserved {
				monitors[i].Name = candidate
				names[candidate] = 1
				break
			}
			suffix++
		}
		names[monitor.Name] = suffix
	}
}

func normalizeInteger(raw any, field string, index, fallback int) (int, *APIError) {
	if raw == nil || raw == "" {
		return fallback, nil
	}
	var value int64
	var err error
	switch v := raw.(type) {
	case json.Number:
		value, err = v.Int64()
	case string:
		value, err = strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	default:
		err = fmt.Errorf("unsupported value")
	}
	if err != nil || value > math.MaxInt || value < math.MinInt {
		return 0, &APIError{Status: 400, Message: field + " must be an integer", Details: map[string]any{"index": index}}
	}
	return int(value), nil
}

func normalizeBool(raw any) (bool, bool) {
	switch value := raw.(type) {
	case bool:
		return value, true
	case string:
		parsed, err := strconv.ParseBool(strings.TrimSpace(value))
		return parsed, err == nil
	case json.Number:
		if value.String() == "0" {
			return false, true
		}
		if value.String() == "1" {
			return true, true
		}
	}
	return false, false
}

func clamp(value, minimum, maximum int) int {
	if value < minimum {
		return minimum
	}
	if value > maximum {
		return maximum
	}
	return value
}

func secondsDuration(value int) time.Duration {
	if value < 1 {
		value = 1
	}
	maxDuration := time.Duration(1<<63 - 1)
	if int64(value) > int64(maxDuration/time.Second) {
		return maxDuration
	}
	return time.Duration(value) * time.Second
}
