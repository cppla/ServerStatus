package main

import (
	"encoding/json"
	"maps"
	"math"
	"strconv"
	"time"
)

// Interface readings are immutable once installed. Snapshots can share them
// after releasing the node lock, including while encoding the state file.
type interfaceReading struct {
	BootID   string                   `json:"boot_id,omitempty"`
	Explicit bool                     `json:"explicit,omitempty"`
	Raw      bool                     `json:"raw,omitempty"`
	Bytes    map[string]int64         `json:"bytes"`
	Standby  map[string]bridgeReading `json:"standby,omitempty"`
	Missing  map[string]int64         `json:"missing,omitempty"`

	// Used only during the transition from name-adjusted to kernel counters.
	checkpoint *trafficCheckpoint
	excluded   map[string]bool
}

type trafficCheckpoint struct {
	uptime int64
	bytes  map[string]int64
}

func stableInterfaceID(id string) bool {
	if len(id) < 2 || id[0] != 'i' || id[1] == '0' {
		return false
	}
	_, err := strconv.ParseUint(id[1:], 10, 31)
	return err == nil
}

// A cutover sample has to describe exactly the same boot and meters as the
// first raw report. Reject the whole sample if either direction is invalid.
func addTrafficCheckpoint(data json.RawMessage, in, out *interfaceReading, uptime int64) {
	var c struct {
		Uptime   int64               `json:"uptime"`
		BootID   string              `json:"boot_id"`
		Explicit *bool               `json:"explicit"`
		Counters map[string][]*int64 `json:"counters"`
	}
	if json.Unmarshal(data, &c) != nil || c.Uptime <= 0 || c.Uptime > uptime ||
		c.BootID != in.BootID || c.Explicit == nil || *c.Explicit != in.Explicit || len(c.Counters) != len(in.Bytes) {
		return
	}
	rx, tx := make(map[string]int64, len(c.Counters)), make(map[string]int64, len(c.Counters))
	for id, pair := range c.Counters {
		if _, ok := in.Bytes[id]; !ok || len(pair) != 2 || pair[0] == nil || pair[1] == nil ||
			*pair[0] < 0 || *pair[1] < 0 || *pair[0] > in.Bytes[id] || *pair[1] > out.Bytes[id] {
			return
		}
		rx[id], tx[id] = *pair[0], *pair[1]
	}
	in.checkpoint = &trafficCheckpoint{c.Uptime, rx}
	out.checkpoint = &trafficCheckpoint{c.Uptime, tx}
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
		if s.TrafficExplicit || s.TrafficBootID != "" || s.TrafficRaw {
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
		raw := s.TrafficRaw && s.TrafficBootID != ""
		in = &interfaceReading{BootID: s.TrafficBootID, Explicit: s.TrafficExplicit, Bytes: make(map[string]int64, len(counters))}
		out = &interfaceReading{BootID: s.TrafficBootID, Explicit: s.TrafficExplicit, Bytes: make(map[string]int64, len(counters))}
		for id, pair := range counters {
			if id == "" || len(pair) != 2 || pair[0] == nil || pair[1] == nil ||
				*pair[0] < 0 || *pair[1] < 0 || *pair[0] > math.MaxInt64-rx || *pair[1] > math.MaxInt64-tx {
				break
			}
			in.Bytes[id], out.Bytes[id] = *pair[0], *pair[1]
			raw = raw && stableInterfaceID(id)
			rx += *pair[0]
			tx += *pair[1]
		}
		if len(in.Bytes) == len(counters) && rx == s.NetworkIn && tx == s.NetworkOut {
			in.Raw, out.Raw = raw, raw
			if raw && !s.TrafficExplicit && len(s.TrafficExcluded) > 0 {
				in.excluded = make(map[string]bool, len(s.TrafficExcluded))
				for _, id := range s.TrafficExcluded {
					in.excluded[id] = true
				}
				out.excluded = in.excluded
			}
			if raw && len(s.TrafficCheckpoint) > 0 {
				addTrafficCheckpoint(s.TrafficCheckpoint, in, out, s.Uptime)
			}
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
func bridgeExtra(increase int64, ports []string, credited map[string]int64) int64 {
	for _, port := range ports {
		increase -= min(increase, credited[port])
	}
	return increase
}

// The last automatic interface can become ineligible while there are no
// remaining counters to report. Retire only confirmed exclusions. A failed
// read or a missing explicitly selected interface keeps its baseline.
func (b *trafficCounter) excludeUnavailable(bootID string, excluded []string) bool {
	prev := b.Interfaces
	if prev == nil || !prev.Raw || prev.Explicit || prev.BootID != bootID || bootID == "" {
		return false
	}
	var next *interfaceReading
	for _, id := range excluded {
		_, present := prev.Bytes[id]
		_, missing := prev.Missing[id]
		if !present && !missing {
			continue
		}
		if next == nil {
			copy := *prev
			copy.Bytes, copy.Missing = maps.Clone(prev.Bytes), maps.Clone(prev.Missing)
			copy.Standby = nil
			next = &copy
		}
		delete(next.Bytes, id)
		delete(next.Missing, id)
	}
	if next == nil {
		return false
	}
	b.Interfaces, b.NeedsReview = next, true
	return true
}

// An absent automatic meter is not a zero reading. Keep its last sample
// until its ifindex returns, unless it has become a redundant bridge or the
// selection changed. Bound the history on hosts with short-lived devices.
func (next *interfaceReading) rememberMissing(prev *interfaceReading) {
	const maxMissing = 256
	keep := func(id string, value int64) {
		if _, present := next.Bytes[id]; present {
			return
		}
		if _, standby := next.Standby[id]; standby || next.excluded[id] || len(next.Missing) >= maxMissing {
			return
		}
		if next.Missing == nil {
			next.Missing = make(map[string]int64)
		}
		next.Missing[id] = value
	}
	for id, value := range prev.Bytes {
		keep(id, value)
	}
	for id, value := range prev.Missing {
		keep(id, value)
	}
}

// A manual reset must also end intervals on currently absent devices. Keep
// older snapshots immutable, including the one used for reset rollback.
func (b *trafficCounter) clearMissing() {
	if b.Interfaces != nil && len(b.Interfaces.Missing) > 0 {
		current := *b.Interfaces
		current.Missing = nil
		b.Interfaces = &current
	}
}

func (b *trafficCounter) validCutover(next *interfaceReading, uptime int64, now time.Time) bool {
	prev, cp := b.Interfaces, next.checkpoint
	if cp == nil || prev.Raw || !next.Raw || prev.BootID != next.BootID || prev.Explicit != next.Explicit ||
		len(prev.Bytes) != len(next.Bytes) || b.Uptime <= 0 || cp.uptime < b.Uptime || b.ObservedAt.IsZero() {
		return false
	}
	gap := now.Sub(b.ObservedAt)
	if gap < 0 || uptime-cp.uptime > int64(gap/time.Second)+2 {
		return false
	}
	for id := range prev.Bytes {
		if _, present := next.Bytes[id]; !present {
			return false
		}
	}
	return true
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
		return max(0, current-b.Last), current < b.Last
	}
	raw := prev.Raw && next.Raw && prev.BootID != "" && prev.BootID == next.BootID
	recoverMissing := raw && !prev.Explicit && !next.Explicit
	if recoverMissing {
		next.rememberMissing(prev)
	}
	cutover := b.validCutover(next, uptime, now)
	var credited map[string]int64
	if len(prev.Standby) != 0 || len(next.Standby) != 0 {
		credited = make(map[string]int64, len(next.Bytes))
	}
	var delta int64
	review := len(prev.Bytes) != len(next.Bytes) || len(prev.Missing) != len(next.Missing) || prev.Explicit != next.Explicit
	for device, value := range next.Bytes {
		last, ok := prev.Bytes[device]
		if !ok && recoverMissing {
			last, ok = prev.Missing[device]
			review = true
		}
		if !ok {
			review = true
			continue
		}
		if cutover && next.checkpoint.bytes[device] < last {
			// The old psutil wrap cache could exceed the kernel counter.
			// Account for the measured interval once, even if the new value
			// has already passed that artificial high-water mark.
			last = next.checkpoint.bytes[device]
			review = true
		}
		if value < last {
			review = true
			if !raw {
				continue
			}
			// Only two raw readings on the same boot and ifindex establish
			// a reset. The post-reset bytes belong to this direction alone.
			last = 0
		}
		delta += value - last
		if credited != nil {
			credited[device] = value - last
		}
	}
	if review && !prev.Explicit && !next.Explicit {
		for id, bridge := range prev.Standby {
			if value, selected := next.Bytes[id]; selected && value > bridge.Bytes {
				delta += min(bridgeExtra(value-bridge.Bytes, bridge.Ports, credited), math.MaxInt64-delta)
			}
		}
		for id, bridge := range next.Standby {
			if value, selected := prev.Bytes[id]; selected && bridge.Bytes > value {
				delta += min(bridgeExtra(bridge.Bytes-value, bridge.Ports, credited), math.MaxInt64-delta)
			}
		}
	}
	return delta, review
}
