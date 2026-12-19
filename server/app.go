package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"math"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Options struct {
	ConfigPath          string
	StatsPath           string
	WebDir              string
	HTTPAddr            string
	AgentAddr           string
	AdminToken          string
	CORSOrigin          string
	InsecureCallbackTLS bool
	Verbose             bool
}

type NodeState struct {
	Config       ServerConfig
	PublicID     string
	Connected    bool
	Connection   net.Conn
	ConnectionID uint64
	Online4      bool
	Online6      bool
	Stats        AgentStats
	HasUpdate    bool
	TrafficIn    trafficCounter
	TrafficOut   trafficCounter
	AlarmLast    map[string]time.Time
	OfflineDue   time.Time
	Pong         bool
}

type App struct {
	opts      Options
	startedAt time.Time
	ctx       context.Context
	cancel    context.CancelFunc

	mutationMu sync.Mutex
	configMu   sync.RWMutex
	document   ConfigDocument
	runtime    RuntimeConfig

	nodeMu        sync.RWMutex
	nodes         map[string]*NodeState
	connectionID  atomic.Uint64
	generation    atomic.Uint64
	agentRunning  atomic.Bool
	reloadPending atomic.Bool

	certMu sync.RWMutex
	certs  map[string]*CertState

	persistMu     sync.Mutex
	persistFailed atomic.Bool
	journal       trafficJournal
	logger        *log.Logger
}

const statsFlushInterval = time.Minute

func NewApp(opts Options) (*App, error) {
	doc, runtime, err := readConfig(opts.ConfigPath)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	app := &App{
		opts:      opts,
		startedAt: time.Now(),
		ctx:       ctx,
		cancel:    cancel,
		logger:    log.New(os.Stdout, "serverstatus ", log.LstdFlags|log.Lmicroseconds),
	}
	app.applyValidatedConfig(doc, runtime, false)
	if err := app.restorePersistentState(); err != nil {
		cancel()
		return nil, err
	}
	return app, nil
}

func (a *App) StartBackground() {
	go a.statsLoop()
	go a.sslLoop()
}

func (a *App) Close() {
	a.cancel()
	a.disconnectAll()
	if err := a.PersistStats(); err != nil {
		a.logger.Printf("write stats at shutdown: %v", err)
	}
}

// Capture the document and its revision under the same lock. Identical config
// contents can belong to a newly created node after an intervening deletion.
type configSnapshot struct {
	document   ConfigDocument
	revision   string
	generation uint64
}

func (a *App) configRevision(generation uint64) string {
	return fmt.Sprintf("%x-%x", a.startedAt.UnixNano(), generation)
}

func (a *App) checkConfigRevision(expected string) *APIError {
	if expected != "" && expected != a.configRevision(a.generation.Load()) {
		return &APIError{Status: 412, Message: "configuration has changed; refresh before editing"}
	}
	return nil
}

func (a *App) ConfigSnapshot() ConfigDocument {
	return a.versionedConfig().document
}

func (a *App) versionedConfig() configSnapshot {
	a.configMu.RLock()
	defer a.configMu.RUnlock()
	clone, err := cloneDocument(a.document)
	if err != nil {
		panic(err)
	}
	generation := a.generation.Load()
	return configSnapshot{clone, a.configRevision(generation), generation}
}

func (a *App) replaceConfig(input ConfigDocument, revision string) (configSnapshot, *APIError) {
	a.mutationMu.Lock()
	defer a.mutationMu.Unlock()
	if err := a.checkConfigRevision(revision); err != nil {
		return configSnapshot{}, err
	}
	return a.saveConfigLocked(input)
}

func (a *App) mutateConfig(revision string, mutate func(ConfigDocument) *APIError) (configSnapshot, *APIError) {
	a.mutationMu.Lock()
	defer a.mutationMu.Unlock()
	if err := a.checkConfigRevision(revision); err != nil {
		return configSnapshot{}, err
	}
	doc := a.ConfigSnapshot()
	if err := mutate(doc); err != nil {
		return configSnapshot{}, err
	}
	return a.saveConfigLocked(doc)
}

func (a *App) saveConfigLocked(doc ConfigDocument) (configSnapshot, *APIError) {
	normalized, runtime, apiErr := normalizeConfigWithServers(doc, a.runtime.Servers)
	if apiErr != nil {
		return configSnapshot{}, apiErr
	}
	if apiErr := validateMonitorEdits(a.document, normalized); apiErr != nil {
		return configSnapshot{}, apiErr
	}
	// File loading accepts old configurations with omitted collections. A
	// replacement must be complete: omitted or null must never mean "delete".
	for _, key := range []string{"servers", "monitors", "sslcerts", "watchdog"} {
		if doc[key] == nil {
			return configSnapshot{}, &APIError{Status: 400, Message: key + " must be an array in a full configuration", Details: map[string]any{"field": key}}
		}
	}
	if apiErr := a.prepareServerEdits(normalized, runtime, true); apiErr != nil {
		return configSnapshot{}, apiErr
	}
	if err := writeConfig(a.opts.ConfigPath, normalized); err != nil {
		return configSnapshot{}, &APIError{Status: 500, Message: "config could not be written", Details: map[string]any{"error": err.Error()}}
	}
	if err := a.applyValidatedConfig(normalized, runtime, true); err != nil {
		return configSnapshot{}, err
	}
	return a.versionedConfig(), nil
}

// mutationMu serializes edits. Never accept an old instance copied into a new
// node by an API client. The offline menu stamps additions in the config file
// itself, so the change survives even when the server cannot write stats.
func (a *App) prepareServerEdits(doc ConfigDocument, runtime RuntimeConfig, api bool) *APIError {
	previous := make(map[string]string, len(a.runtime.Servers))
	for _, old := range a.runtime.Servers {
		previous[old.Username] = old.TrafficInstance
	}
	changed := len(runtime.Servers) != len(previous)
	for i := range runtime.Servers {
		server := &runtime.Servers[i]
		instance, existed := previous[server.Username]
		if !existed && strings.ContainsAny(server.Username, ":/") {
			return &APIError{Status: 400, Message: "节点登录用户名不能包含冒号或斜杠", Details: map[string]any{"field": "username", "index": i}}
		}
		if !existed || (!api && instance != server.TrafficInstance) {
			changed = true
		}
		if api {
			if !existed {
				instance = rand.Text()
			}
			server.TrafficInstance = instance
			item := doc["servers"].([]any)[i].(map[string]any)
			if instance == "" {
				delete(item, "traffic_instance")
			} else {
				item["traffic_instance"] = instance
			}
		}
	}
	// Checkpoint before changing membership. Instance matching also prevents
	// reusing an earlier ledger if a subsequent write fails.
	if changed {
		if err := a.persistStats(false); err != nil {
			return &APIError{Status: 500, Message: "无法保存现有流量账本，已取消节点变更", Details: map[string]any{"error": err.Error()}}
		}
	}
	return nil
}

func (a *App) ReloadConfig() *APIError {
	a.mutationMu.Lock()
	defer a.mutationMu.Unlock()
	doc, runtime, err := readConfig(a.opts.ConfigPath)
	if err != nil {
		if apiErr, ok := err.(*APIError); ok {
			return apiErr
		}
		return &APIError{Status: 500, Message: "config could not be reloaded", Details: map[string]any{"error": err.Error()}}
	}
	if apiErr := validateMonitorEdits(a.document, doc); apiErr != nil {
		return apiErr
	}
	if apiErr := a.prepareServerEdits(doc, runtime, false); apiErr != nil {
		return apiErr
	}
	return a.applyValidatedConfig(doc, runtime, true)
}

func (a *App) applyValidatedConfig(doc ConfigDocument, runtime RuntimeConfig, disconnect bool) *APIError {
	a.configMu.Lock()
	a.nodeMu.Lock()
	oldNodes := a.nodes
	newNodes := make(map[string]*NodeState, len(runtime.Servers))
	connections := make([]net.Conn, 0)
	for _, server := range runtime.Servers {
		node := &NodeState{Config: server, AlarmLast: make(map[string]time.Time)}
		old := oldNodes[server.Username]
		if old != nil && server.TrafficInstance != "" && old.Config.TrafficInstance != server.TrafficInstance {
			old = nil
		}
		if old != nil {
			node.PublicID = old.PublicID
			node.TrafficIn = old.TrafficIn
			node.TrafficOut = old.TrafficOut
			copyWatchdogCooldowns(node.AlarmLast, old.AlarmLast, runtime.Watchdogs)
			if !server.Disabled && !old.Config.Disabled {
				node.OfflineDue = old.OfflineDue
				if disconnect && old.Connected {
					a.scheduleOfflineCheck(node)
				}
			}
		} else if server.TrafficInstance != "" {
			// Bind new logins to the public_id already persisted by v2.0.2.
			// A rollback can rewrite stats without losing the instance check.
			sum := sha256.Sum256([]byte("serverstatus:instance:v1\x00" + server.Username + "\x00" + server.TrafficInstance))
			node.PublicID = fmt.Sprintf("%x", sum[:16])
		} else {
			node.PublicID = rand.Text()
		}
		if old != nil && sameServerIdentity(old.Config, server) {
			node.Stats = old.Stats
		}
		newNodes[server.Username] = node
	}
	if disconnect {
		for _, node := range oldNodes {
			if node.Connection != nil {
				connections = append(connections, node.Connection)
			}
		}
	}
	a.document = doc
	a.runtime = runtime
	a.nodes = newNodes
	a.generation.Add(1)
	a.nodeMu.Unlock()
	a.configMu.Unlock()

	a.reconcileCerts(runtime.SSLCerts)
	if disconnect {
		closeAgentConnections(connections, "Server reloading...\n")
		a.reloadPending.Store(true)
		if err := a.PersistStats(); err != nil {
			a.logger.Printf("write stats after config change: %v", err)
			return &APIError{Status: 500, Message: "配置已生效，但流量账本未能保存，请检查存储并刷新配置", Details: map[string]any{"error": err.Error()}}
		}
	}
	return nil
}

func sameServerIdentity(left, right ServerConfig) bool {
	return left.Username == right.Username && left.Name == right.Name && left.Type == right.Type && left.Host == right.Host && left.Location == right.Location
}

func (a *App) disconnectAll() {
	a.nodeMu.Lock()
	connections := make([]net.Conn, 0)
	for _, node := range a.nodes {
		if node.Connected {
			// On startup a previously connected agent gets a fresh reconnect grace period.
			node.OfflineDue = time.Now().Add(offlineGrace)
		}
		if node.Connection != nil {
			connections = append(connections, node.Connection)
			node.Connection = nil
		}
		node.Connected = false
		node.Online4 = false
		node.Online6 = false
	}
	a.nodeMu.Unlock()
	closeAgentConnections(connections, "Server shutting down...\n")
}

func closeAgentConnections(connections []net.Conn, message string) {
	// A client that stopped reading must not hold up the final ledger flush
	// for a full report timeout. Use one deadline for the entire group.
	deadline := time.Now().Add(time.Second)
	for _, conn := range connections {
		_ = conn.SetWriteDeadline(deadline)
		_, _ = io.WriteString(conn, message)
		_ = conn.Close()
	}
}

func (a *App) statsLoop() {
	ticker := time.NewTicker(statsFlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
		}
		if err := a.PersistStats(); err != nil {
			a.logger.Printf("write stats: %v", err)
		}
	}
}

func (a *App) SnapshotStats() map[string]any {
	result := a.snapshotStats(false)
	if a.reloadPending.Swap(false) {
		result["reload"] = true
	}
	return result
}

func (a *App) snapshotStats(persist bool) map[string]any {
	a.configMu.RLock()
	runtime := a.runtime
	a.nodeMu.RLock()
	a.configMu.RUnlock()
	defer a.nodeMu.RUnlock()
	return a.snapshotStatsLocked(runtime, persist)
}

// The caller holds nodeMu so all rows and their durable state describe one snapshot.
func (a *App) snapshotStatsLocked(runtime RuntimeConfig, persist bool) map[string]any {
	now := time.Now()
	servers := make([]any, 0, len(runtime.Servers))
	var saved map[string]persistedNode
	if persist {
		saved = make(map[string]persistedNode, len(runtime.Servers))
	}
	for _, server := range runtime.Servers {
		node := a.nodes[server.Username]
		if node == nil {
			continue
		}
		if persist {
			saved[trafficNodeID(server.Username)] = persistedNode{
				PublicID: node.PublicID,
				In:       node.TrafficIn, Out: node.TrafficOut, OS: node.Stats.OS, CPUModel: node.Stats.CPUModel,
				AlarmLast: maps.Clone(node.AlarmLast), AwaitReconnect: node.Connected || !node.OfflineDue.IsZero(),
			}
		}
		if server.Disabled {
			continue
		}
		period := trafficPeriodStart(now, server.MonthStart)
		monthIn, monthOut := node.TrafficIn.usage(period), node.TrafficOut.usage(period)
		base := map[string]any{
			"node_id": node.PublicID,
			"name":    server.Name, "type": server.Type, "host": server.Host, "location": server.Location,
			"online4": false, "online6": false,
			"network_in": node.TrafficIn.Last, "network_out": node.TrafficOut.Last,
			"month_network_in": monthIn, "month_network_out": monthOut,
			"last_network_in": node.TrafficIn.Last - monthIn, "last_network_out": node.TrafficOut.Last - monthOut,
			"traffic_period_in": node.TrafficIn.Period, "traffic_period_out": node.TrafficOut.Period,
		}
		if (!persist && a.persistFailed.Load()) || node.TrafficIn.Unavailable || node.TrafficOut.Unavailable ||
			(node.TrafficIn.NeedsReview && period <= node.TrafficIn.Period) ||
			(node.TrafficOut.NeedsReview && period <= node.TrafficOut.Period) {
			base["traffic_needs_review"] = true
		}
		if node.Connected && node.HasUpdate {
			s := node.Stats
			if len(s.missingMetrics) > 0 {
				base["missing_metrics"] = s.missingMetrics
			}
			base["online4"] = node.Online4
			base["online6"] = node.Online6
			base["uptime"] = formatUptime(s.Uptime)
			base["load_1"], base["load_5"], base["load_15"] = round2(s.Load1), round2(s.Load5), round2(s.Load15)
			base["ping_10010"], base["ping_189"], base["ping_10086"] = round2(s.Ping10010), round2(s.Ping189), round2(s.Ping10086)
			base["time_10010"], base["time_189"], base["time_10086"] = s.Time10010, s.Time189, s.Time10086
			base["tcp_count"], base["udp_count"] = s.TCPCount, s.UDPCount
			base["process_count"], base["thread_count"] = s.ProcessCount, s.ThreadCount
			base["network_rx"], base["network_tx"] = s.NetworkRX, s.NetworkTX
			base["cpu"], base["cpu_cores"], base["cpu_model"] = int(s.CPU), s.CPUCores, s.CPUModel
			base["memory_total"], base["memory_used"] = s.MemoryTotal, s.MemoryUsed
			base["swap_total"], base["swap_used"] = s.SwapTotal, s.SwapUsed
			base["hdd_total"], base["hdd_used"] = s.HDDTotal, s.HDDUsed
			if s.HDDIncomplete {
				base["hdd_incomplete"] = true
			}
			base["io_read"], base["io_write"] = s.IORead, s.IOWrite
			base["custom"], base["os"] = s.Custom, s.OS
			if len(s.MonitorResults) > 0 {
				base["monitor_results"] = s.MonitorResults
			}
		} else {
			base["os"] = node.Stats.OS
			base["cpu_model"] = node.Stats.CPUModel
		}
		servers = append(servers, base)
	}
	targets := make([]string, len(runtime.Monitors))
	for i, monitor := range runtime.Monitors {
		targets[i] = monitor.Name
	}
	result := map[string]any{
		"monitor_targets": targets,
		"servers":         servers,
		"sslcerts":        a.sslSnapshot(runtime.SSLCerts, now),
		"updated":         strconv.FormatInt(now.Unix(), 10),
	}
	if persist {
		result["node_state"] = saved
		if alarms := a.sslAlarmSnapshot(); len(alarms) > 0 {
			result["ssl_alarm_state"] = alarms
		}
	}
	return result
}

func (a *App) PersistStats() error {
	return a.persistStats(true)
}

func (a *App) persistStats(markFailure bool) error {
	a.persistMu.Lock()
	defer a.persistMu.Unlock()
	err := a.writeSnapshotLocked(a.snapshotStats(true))
	// A rejected preflight has not committed an edit or accepted new data.
	if err == nil || markFailure {
		a.persistFailed.Store(err != nil)
	}
	return err
}

func trafficPeriodStart(at time.Time, monthStart int) string {
	day := clamp(monthStart, 1, 28)
	year, month, today := at.Date()
	if today < day {
		month--
	}
	return time.Date(year, month, day, 0, 0, 0, 0, at.Location()).Format(time.DateOnly)
}

type trafficCounter struct {
	Last        int64             `json:"last"`
	Used        int64             `json:"used"`
	Period      string            `json:"period"`
	Uptime      int64             `json:"uptime,omitempty"`
	ObservedAt  time.Time         `json:"observed_at,omitzero"`
	Interfaces  *interfaceReading `json:"interfaces,omitempty"`
	NeedsReview bool              `json:"needs_review,omitempty"`
	Unavailable bool              `json:"unavailable,omitempty"`
	// Until the first live report, remember what the old public row provided.
	LegacySource string `json:"legacy_source,omitempty"`
}

// Return true when a future cumulative reading alone may not reconstruct the
// interval from the previous disk snapshot.
func (b *trafficCounter) update(current, uptime int64, period string, now time.Time, interfaces *interfaceReading) bool {
	if current < 0 {
		return false
	}
	hasPrevious := b.Period != "" || b.Last > 0 || b.Used > 0
	rollover := b.Period != "" && period > b.Period
	checkpoint := !hasPrevious || rollover || (interfaces == nil) != (b.Interfaces == nil) ||
		(interfaces != nil && b.Interfaces != nil && b.Interfaces.Raw != interfaces.Raw)
	if rollover {
		// Only the interval ending with this report belongs on the new bill.
		// Earlier migrations saved both an opening offset and an actual reading
		// in Last. Without an observation or recorded usage these are ambiguous.
		unknownLast := b.LegacySource == "baseline" || (b.LegacySource == "" && b.ObservedAt.IsZero() && b.Last > 0 && b.Used == 0)
		b.Used = 0
		b.NeedsReview = unknownLast
		hasPrevious = !unknownLast
	}
	if hasPrevious {
		delta, review := b.interval(current, uptime, now, interfaces)
		checkpoint = checkpoint || review || (b.Used == 0 && delta > 0)
		b.Used += min(delta, math.MaxInt64-b.Used)
		b.NeedsReview = b.NeedsReview || review
	}
	if interfaces != nil {
		interfaces.checkpoint = nil
		interfaces.excluded = nil
	}
	b.Period = max(b.Period, period)
	b.Last, b.Uptime, b.ObservedAt = current, uptime, now
	b.Interfaces = interfaces
	b.Unavailable = false
	b.LegacySource = ""
	return checkpoint
}

func (b trafficCounter) rebooted(current, uptime int64, now time.Time) bool {
	if uptime <= 0 {
		return false
	}
	if current < b.Last && uptime < b.Uptime {
		return true
	}
	if b.ObservedAt.IsZero() || now.Before(b.ObservedAt) {
		return false
	}
	// If this boot started after the previous reading, all of its bytes belong
	// to the new boot, even if the new counter has already caught up. Client
	// uptime is sampled in whole seconds and can drift slightly from our clock.
	const tolerance = 2
	elapsed := int64(now.Sub(b.ObservedAt) / time.Second)
	return elapsed-uptime > tolerance ||
		(b.Uptime-uptime > tolerance && uptime-elapsed <= tolerance)
}

func (b trafficCounter) usage(period string) int64 {
	if b.Period != "" && period > b.Period {
		return 0
	}
	return b.Used
}

type persistedNode struct {
	PublicID       string               `json:"public_id,omitempty"`
	In             trafficCounter       `json:"in"`
	Out            trafficCounter       `json:"out"`
	OS             string               `json:"os,omitempty"`
	CPUModel       string               `json:"cpu_model,omitempty"`
	AlarmLast      map[string]time.Time `json:"watchdog_last,omitempty"`
	AwaitReconnect bool                 `json:"await_reconnect,omitempty"`
}

func trafficNodeID(username string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte("serverstatus:traffic:v1\x00"+username)))
}

func legacyTrafficCounter(saved map[string]any, direction, legacyPeriod string) trafficCounter {
	baseline, hasBaseline := snapshotInt64(saved["last_network_"+direction])
	reading, hasReading := snapshotInt64(saved["network_"+direction])
	period := anyString(saved["traffic_period_"+direction])
	if reading == 0 {
		// Offline and never-reported public rows can contain zero placeholders.
		hasReading = hasReading && baseline <= 0 && (period != "" || saved["online4"] == true || saved["online6"] == true)
	} else if reading < 0 {
		hasReading = false
	}
	if !hasBaseline && !hasReading {
		return trafficCounter{}
	}
	b := trafficCounter{Last: max(0, baseline), Period: period, LegacySource: "baseline"}
	if hasReading {
		b.LegacySource = "reading"
		b.Last = reading
		if hasBaseline {
			if baseline < reading-math.MaxInt64 {
				b.Used = math.MaxInt64
			} else {
				b.Used = max(0, reading-baseline)
			}
		}
	}
	if b.Period == "" && (hasReading || baseline != 0) {
		b.Period = legacyPeriod
	}
	return b
}

func round2(value float64) float64 {
	return math.Round(value*100) / 100
}

func formatUptime(seconds int64) string {
	days := seconds / 86400
	if days > 0 {
		return fmt.Sprintf("%d 天", days)
	}
	return fmt.Sprintf("%02d:%02d:%02d", seconds/3600, (seconds/60)%60, seconds%60)
}

type previousStats struct {
	TrafficRevision string                    `json:"traffic_revision"`
	Servers         []map[string]any          `json:"servers"`
	Updated         any                       `json:"updated"`
	NodeState       map[string]persistedNode  `json:"node_state"`
	SSLAlarmState   map[string]certAlarmTimes `json:"ssl_alarm_state"`
}

func readPreviousStats(path string) (*previousStats, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var previous previousStats
	if err := decoder.Decode(&previous); err != nil {
		return nil, err
	}
	if decoder.Decode(new(any)) != io.EOF || (previous.Servers == nil && previous.NodeState == nil) ||
		(previous.NodeState != nil && len(previous.NodeState) < len(previous.Servers)) ||
		(previous.TrafficRevision != "" && previous.NodeState == nil) {
		return nil, errors.New("invalid stats snapshot")
	}
	ids := make(map[string]string, len(previous.NodeState))
	for key, node := range previous.NodeState {
		if node.PublicID != "" {
			if _, duplicate := ids[node.PublicID]; duplicate {
				return nil, errors.New("duplicate traffic identity in stats snapshot")
			}
			ids[node.PublicID] = key
		}
		if node.In.Used < 0 || node.Out.Used < 0 || node.In.Last < 0 || node.Out.Last < 0 {
			return nil, errors.New("negative traffic counter in stats snapshot")
		}
	}
	for _, row := range previous.Servers {
		id := anyString(row["node_id"])
		if previous.NodeState == nil || id == "" {
			continue
		}
		key, found := ids[id]
		node := previous.NodeState[key]
		rx, _ := snapshotInt64(row["month_network_in"])
		tx, _ := snapshotInt64(row["month_network_out"])
		if !found || rx > node.In.Used || tx > node.Out.Used {
			return nil, errors.New("traffic ledger disagrees with saved totals")
		}
	}
	return &previous, nil
}

func (a *App) restorePersistentState() error {
	var previous *previousStats
	var invalid error
	var backup bool
	for _, path := range []string{a.opts.StatsPath, a.opts.StatsPath + "~"} {
		var err error
		previous, err = readPreviousStats(path)
		if err == nil {
			backup = path != a.opts.StatsPath
			break
		}
		if errors.Is(err, os.ErrNotExist) {
			if _, statErr := os.Lstat(path); errors.Is(statErr, os.ErrNotExist) {
				continue
			}
		}
		// An inaccessible primary may be newer than the backup. Starting
		// from an empty or stale ledger would overwrite it at the next flush.
		var fileErr *os.PathError
		if errors.As(err, &fileErr) {
			return fmt.Errorf("cannot read traffic ledger: %w", err)
		}
		invalid = errors.Join(invalid, fmt.Errorf("invalid traffic ledger %q: %w", path, err))
	}
	if previous == nil && invalid != nil {
		return invalid
	}
	if err := a.restoreTrafficJournal(previous, backup); err != nil {
		return fmt.Errorf("restore traffic journal: %w", err)
	}
	if previous == nil {
		return nil // Neither file exists on a normal first start.
	}
	if invalid != nil {
		a.logger.Printf("%v; recovering from %q", invalid, a.opts.StatsPath+"~")
	}
	a.restoreSSLAlarms(previous.SSLAlarmState)
	a.nodeMu.Lock()
	defer a.nodeMu.Unlock()
	if previous.NodeState != nil {
		for username, node := range a.nodes {
			if saved, ok := previous.NodeState[trafficNodeID(username)]; ok {
				if node.Config.TrafficInstance != "" && node.PublicID != saved.PublicID {
					continue
				}
				if saved.PublicID != "" {
					node.PublicID = saved.PublicID
				}
				node.TrafficIn, node.TrafficOut = saved.In, saved.Out
				node.Stats.OS, node.Stats.CPUModel = saved.OS, saved.CPUModel
				copyWatchdogCooldowns(node.AlarmLast, saved.AlarmLast, a.runtime.Watchdogs)
				if saved.AwaitReconnect && !node.Config.Disabled {
					a.scheduleOfflineCheck(node)
				}
			}
		}
		return nil
	}
	// Old files identified nodes by display labels. Only a one-to-one match is reliable.
	candidates := make(map[[4]string][]*NodeState)
	for _, node := range a.nodes {
		c := node.Config
		key := [4]string{c.Name, c.Type, c.Host, c.Location}
		candidates[key] = append(candidates[key], node)
	}
	rows := make(map[[4]string][]map[string]any)
	for _, saved := range previous.Servers {
		key := [4]string{anyString(saved["name"]), anyString(saved["type"]), anyString(saved["host"]), anyString(saved["location"])}
		rows[key] = append(rows[key], saved)
	}
	for key, matches := range candidates {
		if len(matches) != 1 || len(rows[key]) != 1 {
			continue
		}
		node, saved := matches[0], rows[key][0]
		if node.Config.TrafficInstance != "" {
			continue // A newly provisioned node cannot own a legacy row.
		}
		legacyPeriod := ""
		if updated, ok := snapshotInt64(previous.Updated); ok && updated > 0 {
			legacyPeriod = trafficPeriodStart(time.Unix(updated, 0), node.Config.MonthStart)
		}
		node.TrafficIn = legacyTrafficCounter(saved, "in", legacyPeriod)
		node.TrafficOut = legacyTrafficCounter(saved, "out", legacyPeriod)
		node.Stats.OS, node.Stats.CPUModel = anyString(saved["os"]), anyString(saved["cpu_model"])
	}
	return nil
}

func anyString(value any) string {
	if value == nil {
		return ""
	}
	return fmt.Sprint(value)
}

func snapshotInt64(value any) (int64, bool) {
	switch number := value.(type) {
	case json.Number:
		parsed, err := number.Int64()
		return parsed, err == nil
	case string:
		parsed, err := strconv.ParseInt(number, 10, 64)
		return parsed, err == nil
	default:
		return 0, false
	}
}

func (a *App) resetTraffic(username, expectedRevision string) (map[string]any, *APIError) {
	a.mutationMu.Lock()
	defer a.mutationMu.Unlock()
	if err := a.checkConfigRevision(expectedRevision); err != nil {
		return nil, err
	}
	a.persistMu.Lock()
	defer a.persistMu.Unlock()
	// mutationMu keeps the configuration stable. Hold nodeMu through the
	// atomic write so neither an update nor another snapshot can observe a
	// reset that failed to reach the stats file.
	a.nodeMu.Lock()
	defer a.nodeMu.Unlock()
	node := a.nodes[username]
	if node == nil {
		return nil, &APIError{Status: 404, Message: "server was not found", Details: map[string]any{"username": username}}
	}
	if !node.Connected || !node.HasUpdate || (node.Stats.NetworkIn < 0 && node.Stats.NetworkOut < 0) {
		return nil, &APIError{Status: 409, Message: "server has no current traffic counters; it may be offline", Details: map[string]any{"username": username}}
	}
	period := trafficPeriodStart(time.Now(), node.Config.MonthStart)
	monthIn, monthOut := node.TrafficIn.usage(period), node.TrafficOut.usage(period)
	previousIn, previousOut := node.TrafficIn.Last-monthIn, node.TrafficOut.Last-monthOut
	oldIn, oldOut := node.TrafficIn, node.TrafficOut
	networkIn, networkOut := node.Stats.NetworkIn, node.Stats.NetworkOut
	resetIn, resetOut := networkIn >= 0, networkOut >= 0
	if resetIn {
		node.TrafficIn.Used, node.TrafficIn.NeedsReview = 0, false
		node.TrafficIn.clearMissing()
	}
	if resetOut {
		node.TrafficOut.Used, node.TrafficOut.NeedsReview = 0, false
		node.TrafficOut.clearMissing()
	}
	baselineIn := node.TrafficIn.Last - node.TrafficIn.usage(period)
	baselineOut := node.TrafficOut.Last - node.TrafficOut.usage(period)
	networkIn, networkOut = node.TrafficIn.Last, node.TrafficOut.Last
	server := node.Config
	if err := a.writeSnapshotLocked(a.snapshotStatsLocked(a.runtime, true)); err != nil {
		// A failed directory sync occurs after rename has replaced the file.
		// Keep memory consistent with the visible file even in that case.
		if !errors.Is(err, errDirectorySyncAfterRename) {
			node.TrafficIn, node.TrafficOut = oldIn, oldOut
		}
		a.logger.Printf("write stats after traffic reset for %q: %v", username, err)
		return nil, &APIError{Status: 500, Message: "traffic reset could not be persisted", Details: map[string]any{"error": err.Error()}}
	}
	a.persistFailed.Store(false)
	return map[string]any{
		"server": server,
		"stats": map[string]any{
			"reset_in": resetIn, "reset_out": resetOut,
			"month_in_after": node.TrafficIn.usage(period), "month_out_after": node.TrafficOut.usage(period),
			"network_in": networkIn, "network_out": networkOut,
			"previous_last_network_in": previousIn, "previous_last_network_out": previousOut,
			"last_network_in": baselineIn, "last_network_out": baselineOut,
			"month_in_before": monthIn, "month_out_before": monthOut,
		},
	}, nil
}
