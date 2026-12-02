package main

import (
	"encoding/json"
	"math"
	"time"
)

// Interface readings are immutable once installed. Snapshots can share them
// after releasing the node lock, including while encoding the state file.
type interfaceReading struct {
	BootID   string                   `json:"boot_id,omitempty"`
	Explicit bool                     `json:"explicit,omitempty"`
	Bytes    map[string]int64         `json:"bytes"`
	Standby  map[string]bridgeReading `json:"standby,omitempty"`
}

type bridgeReading struct {
	Bytes int64    `json:"bytes"`
	Ports []string `json:"ports"`
}

func (s *AgentStats) interfaceReadings() (in, out *interfaceReading) {
	if s.TrafficUnavailable {
		s.NetworkIn, s.NetworkOut = -1, -1
		return nil, nil
	}
	if len(s.TrafficCounters) == 0 || string(s.TrafficCounters) == "null" {
		if s.TrafficExplicit || s.TrafficBootID != "" {
			s.TrafficUnavailable = true
			s.NetworkIn, s.NetworkOut = -1, -1
		}
		return nil, nil
	}
	var counters map[string][]*int64
	err := json.Unmarshal(s.TrafficCounters, &counters)
	// A malformed detail field must not turn a partial sum into a new billing
	// baseline. Other metrics from this report remain usable.
	var rx, tx int64
	if err == nil && len(counters) > 0 {
		in = &interfaceReading{BootID: s.TrafficBootID, Explicit: s.TrafficExplicit, Bytes: make(map[string]int64, len(counters))}
		out = &interfaceReading{BootID: s.TrafficBootID, Explicit: s.TrafficExplicit, Bytes: make(map[string]int64, len(counters))}
		for id, pair := range counters {
			if id == "" || len(pair) != 2 || pair[0] == nil || pair[1] == nil ||
				*pair[0] < 0 || *pair[1] < 0 || *pair[0] > math.MaxInt64-rx || *pair[1] > math.MaxInt64-tx {
				break
			}
			in.Bytes[id], out.Bytes[id] = *pair[0], *pair[1]
			rx += *pair[0]
			tx += *pair[1]
		}
		if len(in.Bytes) == len(counters) && rx == s.NetworkIn && tx == s.NetworkOut {
			if !s.TrafficExplicit && len(s.TrafficStandby) > 0 {
				addStandbyBridges(s.TrafficStandby, in, out)
			}
			return in, out
		}
	}
	s.NetworkIn, s.NetworkOut = -1, -1
	s.TrafficUnavailable = true
	return nil, nil
}

func addStandbyBridges(raw json.RawMessage, in, out *interfaceReading) {
	var bridges map[string]struct {
		Bytes []*int64 `json:"bytes"`
		Ports []string `json:"ports"`
	}
	if json.Unmarshal(raw, &bridges) != nil {
		return
	}
	in.Standby = make(map[string]bridgeReading)
	out.Standby = make(map[string]bridgeReading)
	for id, bridge := range bridges {
		if _, selected := in.Bytes[id]; selected || id == "" || len(bridge.Bytes) != 2 ||
			bridge.Bytes[0] == nil || bridge.Bytes[1] == nil || *bridge.Bytes[0] < 0 || *bridge.Bytes[1] < 0 || len(bridge.Ports) == 0 {
			continue
		}
		valid := true
		seen := make(map[string]bool, len(bridge.Ports))
		for _, port := range bridge.Ports {
			if _, ok := in.Bytes[port]; !ok || seen[port] {
				valid = false
				break
			}
			seen[port] = true
		}
		if valid {
			in.Standby[id] = bridgeReading{*bridge.Bytes[0], bridge.Ports}
			out.Standby[id] = bridgeReading{*bridge.Bytes[1], bridge.Ports}
		}
	}
}

// A formerly redundant bridge may become the only way to reach another
// network. Recover its observed increase on a topology change, discounting
// bytes already credited on the ports which covered the bridge.
func bridgeExtra(increase int64, ports []string, prev, next *interfaceReading) int64 {
	for _, port := range ports {
		old, was := prev.Bytes[port]
		current, is := next.Bytes[port]
		if was && is && current > old {
			increase -= min(increase, current-old)
		}
	}
	return increase
}

// Only credit differences on the same observed meter. A newly selected
// device might already contain months of traffic from before it was selected.
func (b *trafficCounter) interval(current, uptime int64, now time.Time, next *interfaceReading) (int64, bool) {
	prev := b.Interfaces
	// A legacy aggregate doesn't say which devices it represented. An
	// explicitly selected meter may start with a large unrelated lifetime.
	if (prev == nil && next != nil && next.Explicit) || (next == nil && prev != nil && prev.Explicit) {
		return 0, true
	}
	if prev != nil && next != nil && prev.BootID != "" && next.BootID != "" {
		if prev.BootID != next.BootID {
			// Switching the agent to another running host must not import that
			// host's lifetime usage. A boot after our last reading is comparable.
			gap := now.Sub(b.ObservedAt)
			if !b.ObservedAt.IsZero() && gap >= 0 && uptime > 0 && uptime <= int64(gap/time.Second)+2 {
				return current, true
			}
			return 0, true
		}
	} else if b.rebooted(current, uptime, now) {
		return current, true
	}
	if prev == nil || next == nil {
		return max64(0, current-b.Last), current < b.Last
	}
	var delta int64
	review := len(prev.Bytes) != len(next.Bytes)
	for device, value := range next.Bytes {
		last, ok := prev.Bytes[device]
		if !ok || value < last {
			review = true
			continue
		}
		delta += value - last
	}
	if review && !prev.Explicit && !next.Explicit {
		for id, bridge := range prev.Standby {
			if value, selected := next.Bytes[id]; selected && value > bridge.Bytes {
				delta += min(bridgeExtra(value-bridge.Bytes, bridge.Ports, prev, next), math.MaxInt64-delta)
			}
		}
		for id, bridge := range next.Standby {
			if value, selected := prev.Bytes[id]; selected && bridge.Bytes > value {
				delta += min(bridgeExtra(bridge.Bytes-value, bridge.Ports, prev, next), math.MaxInt64-delta)
			}
		}
	}
	return delta, review
}
