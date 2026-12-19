package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sort"
	"strings"
	"time"
)

type AgentServer struct {
	app *App
}

func NewAgentServer(app *App) *AgentServer {
	return &AgentServer{app: app}
}

func (s *AgentServer) Serve(listener net.Listener) error {
	defer listener.Close()
	s.app.logger.Printf("agent TCP listening on %s", listener.Addr())
	s.app.agentRunning.Store(true)
	defer s.app.agentRunning.Store(false)
	go func() {
		<-s.app.ctx.Done()
		_ = listener.Close()
	}()
	for {
		conn, err := listener.Accept()
		if err != nil {
			if s.app.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		go s.handleConnection(conn)
	}
}

func (s *AgentServer) handleConnection(conn net.Conn) {
	defer conn.Close()
	if tcpConn, ok := conn.(*net.TCPConn); ok {
		_ = tcpConn.SetNoDelay(true)
		_ = tcpConn.SetKeepAlive(true)
		_ = tcpConn.SetKeepAlivePeriod(10 * time.Second)
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "Authentication required:\n"); err != nil {
		return
	}

	reader := bufio.NewReaderSize(conn, 64*1024)
	credentials, err := reader.ReadString('\n')
	if err != nil {
		return
	}
	credentials = strings.TrimSpace(credentials)
	parts := strings.SplitN(credentials, ":", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		_, _ = io.WriteString(conn, "Wrong username and/or password.\n")
		return
	}
	family := remoteFamily(conn.RemoteAddr())
	connectionID, monitors, apiErr := s.app.connectAgent(parts[0], parts[1], conn, family)
	if apiErr != nil {
		_, _ = io.WriteString(conn, apiErr.Message+"\n")
		return
	}
	username := parts[0]
	defer s.app.disconnectAgent(username, conn, connectionID)

	if _, err := io.WriteString(conn, "Authentication successful. Access granted.\n"); err != nil {
		return
	}
	// Existing Python agents use recv() instead of a line reader during the
	// handshake. Keep the auth and metadata packets separate for compatibility.
	time.Sleep(20 * time.Millisecond)
	var metadata strings.Builder
	fmt.Fprintf(&metadata, "You are connecting via: IPv%d\n", family)
	for index, monitor := range monitors {
		host := monitor.Host
		if monitor.Type == "tcp" {
			host = tcpMonitorAddress(host)
		}
		payload := map[string]any{"name": monitor.Name, "host": host, "interval": monitor.Interval, "type": monitor.Type, "monitor": index}
		data, _ := json.Marshal(payload)
		metadata.Write(data)
		metadata.WriteByte('\n')
	}
	if _, err := io.WriteString(conn, metadata.String()); err != nil {
		return
	}
	legacyNames := legacyMonitorOrder(monitors)
	reportedFields := make(map[string]*reportedField)

	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), maxRequestBody)
	for scanner.Scan() {
		_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
		line := strings.TrimSpace(scanner.Text())
		switch {
		case line == "monitors end":
			// Only clients requesting a boundary receive it. Writes on this
			// stream follow all the monitor records sent above.
			if _, err := io.WriteString(conn, "monitors end\n"); err != nil {
				return
			}
		case strings.HasPrefix(line, "update"):
			body := []byte(strings.TrimSpace(strings.TrimPrefix(line, "update")))
			update, err := decodeAgentStats(body, reportedFields)
			if err != nil {
				if s.app.agentPong(username, connectionID) {
					_, _ = io.WriteString(conn, "1\n")
				}
				continue
			}
			if len(legacyNames) != 0 {
				update.MonitorResults = legacyMonitorResults(legacyNames, update.Custom)
			}
			if !s.app.updateAgent(username, connectionID, update) {
				return
			}
			if s.app.agentPong(username, connectionID) {
				if s.app.persistFailed.Load() {
					_, _ = io.WriteString(conn, "1\n")
				} else {
					_, _ = io.WriteString(conn, "0\n")
				}
			}
		case strings.HasPrefix(line, "pong"):
			value := strings.TrimSpace(strings.TrimPrefix(line, "pong"))
			s.app.setAgentPong(username, connectionID, value == "1" || strings.EqualFold(value, "on"))
		default:
			if s.app.agentPong(username, connectionID) {
				_, _ = io.WriteString(conn, "1\n")
			}
		}
	}
}

var liveAgentMetrics = [...]string{
	"uptime", "load_1", "load_5", "load_15", "ping_10010", "ping_189", "ping_10086",
	"time_10010", "time_189", "time_10086", "tcp", "udp", "process", "thread",
	"network_rx", "network_tx", "cpu", "memory_total", "memory_used", "swap_total", "swap_used",
	"hdd_total", "hdd_used", "io_read", "io_write",
}

// A non-null field decodes to a pointer to this zero-size type. Its value
// has already been decoded into AgentStats, so there is no need to copy it.
type reportedField struct{}

func (*reportedField) UnmarshalJSON([]byte) error { return nil }

func decodeAgentStats(body []byte, reported map[string]*reportedField) (AgentStats, error) {
	// An omitted traffic counter cannot establish a billing baseline. Zero can.
	update := AgentStats{NetworkIn: -1, NetworkOut: -1}
	if err := json.Unmarshal(body, &update); err != nil {
		return AgentStats{}, err
	}
	// Keep the original values for watchdogs and API consumers. The dashboard
	// also needs to know which zeroes came from absent or null JSON fields.
	clear(reported)
	if err := json.Unmarshal(body, &reported); err != nil {
		return AgentStats{}, err
	}
	for key, value := range reported {
		// Struct decoding accepts case-insensitive field names.
		if canonical := strings.ToLower(key); key != canonical && value != nil {
			reported[canonical] = value
		}
	}
	for _, name := range liveAgentMetrics {
		if reported[name] != nil {
			continue
		}
		switch name {
		case "tcp", "udp", "process", "thread":
			name += "_count"
		}
		update.missingMetrics = append(update.missingMetrics, name)
	}
	return update, nil
}

// Official legacy clients serialize their configured names in sorted order.
// Use the exact names from this handshake when one contains the separator.
func legacyMonitorOrder(monitors []MonitorConfig) []string {
	for _, monitor := range monitors {
		if strings.Contains(monitor.Name, ";") {
			names := make([]string, len(monitors))
			for i, entry := range monitors {
				names[i] = entry.Name
			}
			sort.Strings(names)
			return names
		}
	}
	return nil
}

func legacyMonitorResults(names []string, custom string) [][2]string {
	var results [][2]string
	for i, name := range names {
		rest, ok := strings.CutPrefix(custom, name+"=")
		if !ok {
			return nil
		}
		value, remaining, more := strings.Cut(rest, ";")
		if more != (i+1 < len(names)) {
			return nil
		}
		results = append(results, [2]string{name, value})
		custom = remaining
	}
	return results
}

func remoteFamily(address net.Addr) int {
	host, _, err := net.SplitHostPort(address.String())
	if err == nil {
		if ip := net.ParseIP(host); ip != nil && ip.To4() == nil {
			return 6
		}
	}
	return 4
}

func (a *App) connectAgent(username, password string, conn net.Conn, family int) (uint64, []MonitorConfig, *APIError) {
	a.configMu.RLock()
	defer a.configMu.RUnlock()
	var config *ServerConfig
	for index := range a.runtime.Servers {
		if a.runtime.Servers[index].Username == username {
			server := a.runtime.Servers[index]
			config = &server
			break
		}
	}
	if config == nil || config.Password != password {
		return 0, nil, &APIError{Status: 401, Message: "Wrong username and/or password."}
	}
	if config.Disabled {
		return 0, nil, &APIError{Status: 403, Message: "Server is disabled."}
	}
	a.nodeMu.Lock()
	defer a.nodeMu.Unlock()
	node := a.nodes[username]
	if node == nil {
		return 0, nil, &APIError{Status: 404, Message: "Server is not configured."}
	}
	if node.Connected {
		return 0, nil, &APIError{Status: 409, Message: "Only one connection per user allowed."}
	}
	id := a.connectionID.Add(1)
	node.Connected = true
	node.Connection = conn
	node.ConnectionID = id
	node.OfflineDue = time.Time{}
	node.HasUpdate = false
	node.Pong = false
	node.Online4 = family == 4
	node.Online6 = family == 6
	return id, append([]MonitorConfig(nil), a.runtime.Monitors...), nil
}

func (a *App) disconnectAgent(username string, conn net.Conn, connectionID uint64) {
	a.nodeMu.Lock()
	node := a.nodes[username]
	if node == nil || !node.Connected || node.ConnectionID != connectionID || node.Connection != conn {
		a.nodeMu.Unlock()
		return
	}
	node.Connected = false
	node.Connection = nil
	node.Online4 = false
	node.Online6 = false
	node.HasUpdate = false
	node.Pong = false
	a.scheduleOfflineCheck(node)
	a.nodeMu.Unlock()
}

func (a *App) updateAgent(username string, connectionID uint64, update AgentStats) bool {
	in, out := update.interfaceReadings()
	excluded := update.TrafficExcluded
	update.TrafficCounters, update.TrafficStandby, update.TrafficCheckpoint = nil, nil, nil
	update.TrafficExcluded = nil
	a.nodeMu.Lock()
	node := a.nodes[username]
	if node == nil || !node.Connected || node.ConnectionID != connectionID {
		a.nodeMu.Unlock()
		return false
	}
	if update.Online4 != nil {
		node.Online4 = *update.Online4
	}
	if update.Online6 != nil {
		node.Online6 = *update.Online6
	}
	first := !node.HasUpdate
	node.Stats = update
	node.HasUpdate = true
	now := time.Now()
	period := trafficPeriodStart(now, node.Config.MonthStart)
	oldIn, oldOut := node.TrafficIn.Used, node.TrafficOut.Used
	saveIn := node.TrafficIn.update(update.NetworkIn, update.Uptime, period, now, in)
	saveOut := node.TrafficOut.update(update.NetworkOut, update.Uptime, period, now, out)
	if update.TrafficUnavailable {
		node.TrafficIn.Unavailable, node.TrafficOut.Unavailable = true, true
		if !update.TrafficExplicit && len(excluded) > 0 {
			saveIn = node.TrafficIn.excludeUnavailable(update.TrafficBootID, excluded) || saveIn
			saveOut = node.TrafficOut.excludeUnavailable(update.TrafficBootID, excluded) || saveOut
		}
	}
	if update.TrafficOverlap && update.NetworkIn >= 0 && update.NetworkOut >= 0 {
		node.TrafficIn.NeedsReview, node.TrafficOut.NeedsReview = true, true
	}
	// The first observation and any meter break need a new full baseline.
	// Journal intermediate increases before sending a positive acknowledgement.
	full := saveIn || saveOut || a.persistFailed.Load() || (first && (update.NetworkIn >= 0 || update.NetworkOut >= 0))
	save := node.Connection != nil && (full || node.TrafficIn.Used != oldIn || node.TrafficOut.Used != oldOut)
	a.nodeMu.Unlock()
	if save {
		if err := a.saveAgentTraffic(username, connectionID, full); err != nil {
			a.logger.Printf("write traffic checkpoint: %v", err)
		}
	}
	a.evaluateWatchdogs(username, false)
	return true
}

func (a *App) setAgentPong(username string, connectionID uint64, enabled bool) {
	a.nodeMu.Lock()
	defer a.nodeMu.Unlock()
	if node := a.nodes[username]; node != nil && node.ConnectionID == connectionID {
		node.Pong = enabled
	}
}

func (a *App) agentPong(username string, connectionID uint64) bool {
	a.nodeMu.RLock()
	defer a.nodeMu.RUnlock()
	node := a.nodes[username]
	return node != nil && node.ConnectionID == connectionID && node.Pong
}
