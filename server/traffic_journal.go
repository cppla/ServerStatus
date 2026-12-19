package main

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

// Keep the minute snapshot compatible with old readers. Between snapshots,
// append just the changed node's two absolute counters. No operation here
// adds a delta to a previously replayed delta.
type trafficJournal struct {
	revision string
	active   bool
}

type trafficRecord struct {
	ID  string         `json:"id"`
	In  trafficCounter `json:"in"`
	Out trafficCounter `json:"out"`
}

const journalHeader = "serverstatus-traffic-v1 "

func (a *App) journalPath() string { return a.opts.StatsPath + ".traffic" }

// persistMu covers both the snapshot and its journal. A committed reset or
// membership change must invalidate old records even if the process exits
// between the atomic rename and removal of the old log.
func (a *App) writeSnapshotLocked(snapshot map[string]any) error {
	revision := rand.Text()
	snapshot["traffic_revision"] = revision
	err := writeStatsFile(a.opts.StatsPath, snapshot)
	if err != nil {
		if errors.Is(err, errDirectorySyncAfterRename) {
			// Keep the old journal until a new durable snapshot succeeds.
			a.journal.revision = ""
		}
		return err
	}
	if a.journal.active {
		if err := os.Remove(a.journalPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
			a.logger.Printf("remove previous traffic journal: %v", err)
		}
	}
	a.journal = trafficJournal{revision: revision}
	return nil
}

func (a *App) appendTrafficLocked(record trafficRecord) error {
	line, err := json.Marshal(record)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	path := a.journalPath()
	if !a.journal.active {
		header := []byte(journalHeader + a.journal.revision + "\n")
		if err := atomicWrite(path, append(header, line...), 0600, false); err != nil {
			return err
		}
		a.journal.active = true
		return nil
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		return err
	}
	if _, err = file.Write(line); err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

func (a *App) saveAgentTraffic(username string, connectionID uint64, full bool) error {
	a.persistMu.Lock()
	defer a.persistMu.Unlock()
	if !full && a.journal.revision != "" && !a.persistFailed.Load() {
		// Read the latest state under the persistence lock. A reset may have
		// completed while this report was waiting to write.
		a.nodeMu.RLock()
		node := a.nodes[username]
		if node == nil || node.ConnectionID != connectionID {
			a.nodeMu.RUnlock()
			return nil
		}
		record := trafficRecord{node.PublicID, node.TrafficIn, node.TrafficOut}
		a.nodeMu.RUnlock()
		if err := a.appendTrafficLocked(record); err == nil {
			return nil
		} else {
			// A short write may have left an incomplete last line. Do not
			// append anything else before replacing the full snapshot.
			a.logger.Printf("append traffic journal, retrying full snapshot: %v", err)
		}
	}
	err := a.writeSnapshotLocked(a.snapshotStats(true))
	a.persistFailed.Store(err != nil)
	return err
}

func (a *App) restoreTrafficJournal(previous *previousStats, backup bool) error {
	file, err := os.Open(a.journalPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	if previous == nil {
		return errors.New("traffic journal exists without its stats snapshot")
	}
	reader := bufio.NewReader(file)
	header, err := reader.ReadString('\n')
	if err != nil || !strings.HasPrefix(header, journalHeader) {
		return errors.New("invalid traffic journal header")
	}
	a.journal.active = true
	if previous.TrafficRevision == "" || header != journalHeader+previous.TrafficRevision+"\n" {
		if backup || previous.TrafficRevision == "" {
			return errors.New("no matching primary snapshot for the pending traffic journal")
		}
		a.logger.Printf("ignoring traffic journal from a different snapshot")
		return nil
	}
	byID := make(map[string]string, len(previous.NodeState))
	for key, node := range previous.NodeState {
		if node.PublicID != "" {
			byID[node.PublicID] = key
		}
	}
	for index := 1; ; index++ {
		line, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			if len(line) != 0 {
				a.logger.Printf("ignoring unfinished final traffic record %d", index)
			}
			return nil
		}
		if err != nil {
			return err
		}
		var record trafficRecord
		if err := json.Unmarshal(line, &record); err != nil {
			return fmt.Errorf("traffic record %d: %w", index, err)
		}
		key, known := byID[record.ID]
		node := previous.NodeState[key]
		// All period changes and deliberate resets start a new revision.
		if !known || record.In.Period != node.In.Period || record.Out.Period != node.Out.Period ||
			record.In.Used < node.In.Used || record.Out.Used < node.Out.Used {
			return fmt.Errorf("traffic record %d conflicts with its snapshot", index)
		}
		node.In, node.Out = record.In, record.Out
		previous.NodeState[key] = node
	}
}
