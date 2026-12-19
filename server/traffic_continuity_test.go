package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

func rawReport(rx, tx int64) string {
	return fmt.Sprintf(`{"uptime":120,"traffic_boot_id":"A","traffic_raw":true,"network_in":%d,"network_out":%d,"traffic_counters":{"i2":[%d,%d]}}`, rx, tx, rx, tx)
}

func TestJournalDurabilityAndReset(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, a)
	send(rawReport(100, 200))
	send(rawReport(600, 900))
	initial := mustRead(t, a.opts.StatsPath)
	send(rawReport(650, 980))
	send(rawReport(710, 1030))
	checkInterfaceUsage(t, a, 610, 830, false)
	log := mustRead(t, a.journalPath())
	if !bytes.Equal(initial, mustRead(t, a.opts.StatsPath)) || bytes.Count(log, []byte("\n")) != 3 {
		t.Fatal("steady traffic must only append the two changed records")
	}
	public := a.SnapshotStats()
	if public["traffic_revision"] != nil || strings.Contains(string(log), "s01:secret") {
		t.Fatal("journal metadata escaped its private scope")
	}
	// A kill halfway through the next write must preserve all earlier ACKs.
	if err := os.WriteFile(a.journalPath(), append(log, []byte(`{"id":"partial`)...), 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := NewApp(a.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer recovered.cancel()
	checkInterfaceUsage(t, recovered, 610, 830, false)
	if _, err := a.resetTraffic("s01", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(a.journalPath()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("journal not removed after reset: %v", err)
	}
	// Simulate a crash after rename but before unlink of the previous log.
	if err := os.WriteFile(a.journalPath(), log, 0600); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewApp(a.opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	checkInterfaceUsage(t, restarted, 0, 0, false)
	more, _ := openBillingStream(t, restarted)
	more(rawReport(713, 1041))
	checkInterfaceUsage(t, restarted, 3, 11, false)
}

func TestTrafficFlushWithUnresponsivePeer(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	report, _ := openBillingStream(t, a)
	report(rawReport(100, 200))
	report(rawReport(600, 900))
	report(rawReport(650, 980))
	// net.Pipe does not buffer the shutdown notice. Deliberately do not read.
	done := make(chan struct{})
	go func() {
		a.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("a stalled peer prevented final persistence")
	}
	if row := readPersistedServer(t, a); row["month_network_in"] != float64(550) || row["month_network_out"] != float64(780) {
		t.Fatalf("pending usage lost on close: %v", row)
	}
}

func TestJournalRequiresConsistentSnapshot(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, a)
	send(rawReport(100, 200))
	send(rawReport(600, 900))
	send(rawReport(650, 980))
	log := mustRead(t, a.journalPath())
	snapshot := mustRead(t, a.opts.StatsPath)
	for _, broken := range [][]byte{
		[]byte("unrecognized\n"),
		append(bytes.Clone(log), []byte("{\n")...),
		bytes.Replace(log, []byte(`"used":550`), []byte(`"used":5`), 1),
	} {
		if err := os.WriteFile(a.journalPath(), broken, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := NewApp(a.opts); err == nil || !bytes.Equal(mustRead(t, a.journalPath()), broken) ||
			!bytes.Equal(mustRead(t, a.opts.StatsPath), snapshot) {
			t.Fatal("conflicting traffic files were accepted or overwritten")
		}
	}
	if err := os.WriteFile(a.journalPath(), log, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(a.opts.StatsPath); err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(a.opts); err == nil {
		t.Fatal("orphaned journal treated as a blank installation")
	}
	if err := writeStatsFile(a.opts.StatsPath+"~", map[string]any{"servers": []any{}}); err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(a.opts); err == nil {
		t.Fatal("stale legacy backup silently discarded pending usage")
	}
}

func TestDeliberateExclusionEndsRecovery(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, a)
	send(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":200,"network_out":400,"traffic_counters":{"i2":[100,200],"i3":[100,200]}}`)
	send(rawReport(110, 210))
	send(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":115,"network_out":230,"traffic_counters":{"i2":[115,230]},"traffic_excluded":["i3"]}`)
	send(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":285,"network_out":570,"traffic_counters":{"i2":[130,260],"i3":[155,310]}}`)
	checkInterfaceUsage(t, a, 30, 60, true)
	send(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":290,"network_out":580,"traffic_counters":{"i2":[130,260],"i3":[160,320]}}`)
	checkInterfaceUsage(t, a, 35, 70, true)
}

func TestExclusionOfLastAutomaticMeter(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, a)
	send(rawReport(100, 200))
	send(rawReport(120, 230))
	send(`{"traffic_unavailable":true,"traffic_boot_id":"A","traffic_excluded":["i2"]}`)
	checkInterfaceUsage(t, a, 20, 30, true)
	send(rawReport(500, 700))
	checkInterfaceUsage(t, a, 20, 30, true)
	send(rawReport(530, 740))
	checkInterfaceUsage(t, a, 50, 70, true)
}

func TestBridgeDiscountsCreditedPortReset(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, a)
	send(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":1000,"network_out":1000,"traffic_counters":{"i2":[1000,1000]},"traffic_standby":{"i3":{"bytes":[50,10],"ports":["i2"]}}}`)
	send(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":150,"network_out":100,"traffic_counters":{"i2":[30,40],"i3":[120,60]}}`)
	// The bridge gained 70/50. That already covers the 30/40 recorded on
	// its port after the reset.
	checkInterfaceUsage(t, a, 70, 50, true)
}

func TestRawCounterRecoveryAndFirstCheckpoint(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	send, _ := openBillingStream(t, a)
	send(rawReport(1000, 1000))
	verifyDisk := func(rx, tx int64) {
		t.Helper()
		// No graceful close or manual flush before opening the saved state.
		stored, err := readPreviousStats(a.opts.StatsPath)
		if err != nil {
			t.Fatal(err)
		}
		node := stored.NodeState[trafficNodeID("s01")]
		if node.In.Interfaces == nil || !node.In.Interfaces.Raw || node.In.Used != rx || node.Out.Used != tx {
			t.Fatalf("expected saved %d/%d, got %+v", rx, tx, node)
		}
	}
	verifyDisk(0, 0)
	send(rawReport(1500, 1700))
	verifyDisk(500, 700)
	send(rawReport(41, 1750))
	verifyDisk(541, 750)
	send(rawReport(65, 19))
	verifyDisk(565, 769)
	send(rawReport(65, 19))
	checkInterfaceUsage(t, a, 565, 769, true)
	send(rawReport(80, 40))
	checkInterfaceUsage(t, a, 580, 790, true)
}

func TestTemporaryMissingInterfaceAndManualReset(t *testing.T) {
	for _, reset := range []bool{false, true} {
		t.Run(fmt.Sprint(reset), func(t *testing.T) {
			a := newTestApp(t, minimalTestConfig())
			report, conn := openBillingStream(t, a)
			report(`{"traffic_boot_id":"A","traffic_raw":true,"network_in":200,"network_out":400,"traffic_counters":{"i2":[100,200],"i3":[100,200]}}`)
			report(rawReport(115, 230))
			report(rawReport(119, 238))
			checkInterfaceUsage(t, a, 19, 38, true)
			if reset {
				if _, err := a.resetTraffic("s01", ""); err != nil {
					t.Fatal(err)
				}
			}
			conn.Close()
			a.Close()
			restarted, err := NewApp(a.opts)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(restarted.Close)
			report, _ = openBillingStream(t, restarted)
			const back = `{"traffic_boot_id":"A","traffic_raw":true,"network_in":285,"network_out":570,"traffic_counters":{"i2":[130,260],"i3":[155,310]}}`
			report(back)
			report(back)
			if reset {
				checkInterfaceUsage(t, restarted, 11, 22, true)
			} else {
				checkInterfaceUsage(t, restarted, 85, 170, true)
			}
		})
	}
}

func TestCutoverCreditsMeasuredBytesOnce(t *testing.T) {
	for _, tc := range []struct {
		name, checkpoint       string
		rx, tx, wantRX, wantTX int64
	}{
		{"inflated", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i2":[4432,4716]}}`, 8600, 6800, 4168, 2084},
		{"passed old reading", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i2":[20000,18000]}}`, 26000, 27000, 6000, 9000},
		{"one direction inflated", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i2":[20000,23500]}}`, 26000, 27000, 6000, 4000},
		{"no proof", `null`, 8600, 6800, 0, 0},
		{"other boot", `{"uptime":110,"boot_id":"B","explicit":false,"counters":{"i2":[10,20]}}`, 8600, 6800, 0, 0},
		{"other device", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i3":[10,20]}}`, 8600, 6800, 0, 0},
		{"other scope", `{"uptime":110,"boot_id":"A","explicit":true,"counters":{"i2":[10,20]}}`, 8600, 6800, 0, 0},
		{"too old", `{"uptime":109,"boot_id":"A","explicit":false,"counters":{"i2":[10,20]}}`, 8600, 6800, 0, 0},
		{"future", `{"uptime":112,"boot_id":"A","explicit":false,"counters":{"i2":[10,20]}}`, 8600, 6800, 0, 0},
		{"bad pair", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i2":[10,null]}}`, 8600, 6800, 0, 0},
		{"negative", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i2":[10,-1]}}`, 8600, 6800, 0, 0},
		{"oversized", `{"uptime":110,"boot_id":"A","explicit":false,"counters":{"i2":[10,6801]}}`, 8600, 6800, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newTestApp(t, minimalTestConfig())
			report, _ := openBillingStream(t, a)
			report(`{"uptime":109,"network_in":24500,"network_out":22300,"traffic_boot_id":"A","traffic_counters":{"i2":[24500,22300]}}`)
			report(`{"uptime":110,"network_in":25000,"network_out":23000,"traffic_boot_id":"A","traffic_counters":{"i2":[25000,23000]}}`)
			s := fmt.Sprintf(`{"uptime":111,"network_in":%d,"network_out":%d,"traffic_boot_id":"A","traffic_raw":true,"traffic_counters":{"i2":[%d,%d]},"traffic_checkpoint":%s}`,
				tc.rx, tc.tx, tc.rx, tc.tx, tc.checkpoint)
			report(s)
			report(s)
			checkInterfaceUsage(t, a, 500+tc.wantRX, 700+tc.wantTX, true)
			report(rawReport(tc.rx+50, tc.tx+75))
			checkInterfaceUsage(t, a, 550+tc.wantRX, 775+tc.wantTX, true)
			if bytes.Contains(mustRead(t, a.opts.StatsPath), []byte("checkpoint")) {
				t.Fatal("one-time checkpoint was persisted")
			}
		})
	}
}

func TestRawRequiresStableIdentity(t *testing.T) {
	for _, id := range []string{"eth0", "neth0", "i-1", "i0", "i01", "i", "i2147483648"} {
		s := AgentStats{TrafficRaw: true, TrafficBootID: "A", TrafficCounters: json.RawMessage(fmt.Sprintf(`{"%s":[0,0]}`, id))}
		rx, tx := s.interfaceReadings()
		if rx == nil || tx == nil || rx.Raw || tx.Raw {
			t.Fatalf("invalid index %q treated as raw or discarded", id)
		}
	}
	at := time.Now()
	b := trafficCounter{Last: 900, Uptime: 120, ObservedAt: at, Interfaces: &interfaceReading{BootID: "A", Bytes: map[string]int64{"i2": 900}}}
	next := &interfaceReading{BootID: "A", Raw: true, Bytes: map[string]int64{"i2": 300}, checkpoint: &trafficCheckpoint{120, map[string]int64{"i2": 100}}}
	if b.validCutover(next, 10000, at.Add(time.Second)) {
		t.Fatal("checkpoint predates the last server observation")
	}
}

func TestUnreadableOrDamagedLedgerIsNotReplaced(t *testing.T) {
	a := newTestApp(t, minimalTestConfig())
	path := a.opts.StatsPath
	for _, bad := range []string{`{`, `{}`, `{"servers":[]}!`, `{"servers":[{}],"node_state":{}}`, `{"node_state":{"key":{"in":{"used":-1}}}}`} {
		if err := writeStatsFile(path, map[string]any{"servers": []any{}}); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := NewApp(a.opts); err == nil || string(mustRead(t, path)) != bad {
			t.Fatalf("started with or changed invalid stats %q", bad)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := writeStatsFile(path+"~", map[string]any{"servers": []any{}}); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(a.opts); err == nil {
		t.Fatal("silently replaced a primary read failure with a stale backup")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
}
