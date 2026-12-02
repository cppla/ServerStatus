package main

import (
	"bufio"
	"fmt"
	"net"
	"testing"
	"time"
)

func openBillingStream(t *testing.T, app *App) (func(string), net.Conn) {
	t.Helper()
	client, server := net.Pipe()
	t.Cleanup(func() { client.Close() })
	go NewAgentServer(app).handleConnection(server)
	reader := bufio.NewReader(client)
	readContains(t, reader, "Authentication required")
	fmt.Fprintln(client, "s01:secret")
	readContains(t, reader, "Authentication successful")
	readContains(t, reader, "You are connecting")
	readContains(t, reader, "monitor")
	fmt.Fprintln(client, "pong on")
	return func(report string) {
		t.Helper()
		client.SetDeadline(time.Now().Add(5 * time.Second))
		if _, err := fmt.Fprintln(client, "update", report); err != nil {
			t.Fatal(err)
		}
		readContains(t, reader, "0")
	}, client
}

func checkInterfaceUsage(t *testing.T, app *App, in, out int64, review bool) {
	t.Helper()
	row := app.SnapshotStats()["servers"].([]any)[0].(map[string]any)
	flag, _ := row["traffic_needs_review"].(bool)
	if row["month_network_in"] != in || row["month_network_out"] != out || flag != review {
		t.Fatalf("got month RX/TX=%v/%v review=%t, want %d/%d review=%t",
			row["month_network_in"], row["month_network_out"], flag, in, out, review)
	}
}

func TestInterfaceTrafficReconnectAndReset(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	report, conn := openBillingStream(t, app)
	report(`{"network_in":1100,"network_out":1300,"traffic_counters":{"eth0":[100,300],"removed":[1000,1000]}}`)
	// RX grows and TX falls in aggregate. Only eth0's 70/80 belongs to this interval.
	next := `{"network_in":4170,"network_out":390,"traffic_counters":{"eth0":[170,380],"added":[4000,10]}}`
	report(next)
	report(next)
	checkInterfaceUsage(t, app, 70, 80, true)
	conn.Close()
	app.Close()

	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	checkInterfaceUsage(t, restarted, 70, 80, true)
	report, _ = openBillingStream(t, restarted)
	next = `{"network_in":4185,"network_out":505,"traffic_counters":{"eth0":[180,490],"added":[4005,15]}}`
	report(next)
	checkInterfaceUsage(t, restarted, 85, 195, true)
	if _, err := restarted.resetTraffic("s01", ""); err != nil {
		t.Fatal(err)
	}
	report(next)
	checkInterfaceUsage(t, restarted, 0, 0, false)
	report(`{"network_in":4186,"network_out":507,"traffic_counters":{"eth0":[181,492],"added":[4005,15]}}`)
	checkInterfaceUsage(t, restarted, 1, 2, false)
	// A rollback on one established interface must not cancel the other one's gain.
	report(`{"network_in":450,"network_out":517,"traffic_counters":{"eth0":[400,502],"added":[50,15]}}`)
	checkInterfaceUsage(t, restarted, 220, 12, true)
}

func TestInterfaceTrafficStandbyBridgeTransitions(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	report, _ := openBillingStream(t, app)
	report(`{"network_in":1900,"network_out":1800,"traffic_counters":{"port":[1000,1000],"other":[900,800]},"traffic_standby":{"bridge":{"bytes":[50,10],"ports":["port"]}}}`)
	report(`{"network_in":2080,"network_out":1935,"traffic_counters":{"port":[1010,1015],"other":[1000,900],"bridge":[70,20]}}`)
	// RX has 10 bytes above its covered port; TX fits entirely inside its port.
	// Both directions independently include 100 bytes from the unrelated uplink.
	checkInterfaceUsage(t, app, 120, 115, true)
	report(`{"network_in":2325,"network_out":2015,"traffic_counters":{"port":[1025,1015],"other":[1300,1000]},"traffic_standby":{"bridge":{"bytes":[75,45],"ports":["port"]}}}`)
	// Bridge returns to standby. Its 25 TX bytes never crossed the covered port.
	checkInterfaceUsage(t, app, 435, 240, true)
}

func TestInterfaceTrafficIncompleteReadings(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	report, conn := openBillingStream(t, app)
	report(`{"network_in":0,"network_out":0,"traffic_counters":{"wan":[0,0]}}`)
	report(`{"network_in":10,"network_out":20,"traffic_counters":{"wan":[10,20]}}`)
	checkInterfaceUsage(t, app, 10, 20, false)
	for _, bad := range []string{
		`{"traffic_unavailable":true,"network_in":0,"network_out":0}`,
		`{"traffic_explicit":true,"network_in":0,"network_out":0}`,
		`{"traffic_boot_id":"boot-a","network_in":0,"network_out":0,"traffic_counters":null}`,
		`{"network_in":1,"network_out":1,"traffic_counters":{}}`,
		`{"network_in":0,"network_out":0,"traffic_counters":{"wan":[null,0]}}`,
		`{"network_in":1,"network_out":1,"traffic_counters":{"wan":[-1,1]}}`,
		`{"network_in":1,"network_out":1,"traffic_counters":{"wan":[1,2]}}`,
		`{"network_in":0,"network_out":1,"traffic_counters":{"wan":[9223372036854775807,1],"wan2":[1,0]}}`,
		`{"network_in":0,"traffic_counters":{"wan":[0,0]}}`,
	} {
		report(bad)
		checkInterfaceUsage(t, app, 10, 20, true)
		if _, err := app.resetTraffic("s01", ""); err == nil || err.Status != 409 {
			t.Fatalf("reset with unusable sample %s: got %v, want 409", bad, err)
		}
	}
	conn.Close()
	app.Close()
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	checkInterfaceUsage(t, restarted, 10, 20, true)
	report, _ = openBillingStream(t, restarted)
	report(`{"network_in":200,"network_out":500,"traffic_counters":{"wan":[200,500]}}`)
	checkInterfaceUsage(t, restarted, 200, 500, false)
}

func TestInterfaceTrafficLegacyExplicitTransitions(t *testing.T) {
	app := newTestApp(t, minimalTestConfig())
	report, _ := openBillingStream(t, app)
	report(`{"network_in":100,"network_out":200}`)
	report(`{"network_in":110,"network_out":225}`)
	report(`{"network_in":90000,"network_out":80000,"traffic_explicit":true,"traffic_counters":{"wan":[90000,80000]}}`)
	checkInterfaceUsage(t, app, 10, 25, true)
	report(`{"network_in":90030,"network_out":80040,"traffic_explicit":true,"traffic_counters":{"wan":[90030,80040]}}`)
	report(`{"network_in":300000,"network_out":400000}`)
	checkInterfaceUsage(t, app, 40, 65, true)
	report(`{"network_in":300001,"network_out":400002}`)
	checkInterfaceUsage(t, app, 41, 67, true)
}

func TestInterfaceTrafficBootIdentity(t *testing.T) {
	now := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	period := trafficPeriodStart(now, 1)
	var b trafficCounter
	observe := func(bytes, uptime int64, boot string) {
		b.update(bytes, uptime, period, now, &interfaceReading{BootID: boot, Bytes: map[string]int64{"wan": bytes}})
	}
	observe(1000, 3600, "boot-a")
	now = now.Add(time.Hour)
	observe(1100, 300, "boot-a")
	if b.Used != 100 || b.NeedsReview {
		t.Fatalf("identical boot ID, inconsistent uptime: %+v", b)
	}
	now = now.Add(time.Minute)
	observe(200, 10, "boot-b")
	if b.Used != 300 || !b.NeedsReview {
		t.Fatalf("reboot after previous observation: %+v", b)
	}
	now = now.Add(time.Second)
	observe(10_000_000, 86_400, "other-host")
	if b.Used != 300 || !b.NeedsReview {
		t.Fatalf("unrelated host already running: %+v", b)
	}
}
