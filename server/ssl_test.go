package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"maps"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func sslTestServer(t *testing.T, handshake func(*tls.ClientHelloInfo) (*tls.Config, error)) (*httptest.Server, ConfigDocument) {
	t.Helper()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	server.TLS = &tls.Config{GetConfigForClient: handshake}
	server.StartTLS()
	t.Cleanup(server.Close)
	parsed, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatal(err)
	}
	doc := minimalTestConfig()
	doc["sslcerts"] = []any{map[string]any{
		"name": "local", "domain": server.URL, "port": port, "interval": 7200,
	}}
	return server, doc
}

func sslTestState(app *App, key string) CertState {
	app.certMu.RLock()
	defer app.certMu.RUnlock()
	return *app.certs[key]
}

func waitForSSLCheck(t *testing.T, app *App, config SSLCertConfig, previous time.Time) CertState {
	t.Helper()
	eventually(t, 2*time.Second, func() bool {
		state := sslTestState(app, certKey(config))
		return !state.Checking && state.LastCheck.After(previous)
	})
	return sslTestState(app, certKey(config))
}

func TestSSLFailureAndRecovery(t *testing.T) {
	var rejectHandshake atomic.Bool
	server, doc := sslTestServer(t, func(*tls.ClientHelloInfo) (*tls.Config, error) {
		if rejectHandshake.Load() {
			return nil, errors.New("test TLS failure")
		}
		return nil, nil
	})
	app := newTestApp(t, doc)
	config := app.runtime.SSLCerts[0]
	key := certKey(config)
	app.runDueSSLChecks()
	state := waitForSSLCheck(t, app, config, time.Time{})
	if state.ExpireTS != server.Certificate().NotAfter.Unix() || state.LastError != "" {
		t.Fatalf("initial certificate check: %+v", state)
	}

	for _, phase := range []string{"TLS failure", "recovery", "connection failure"} {
		t.Run(phase, func(t *testing.T) {
			switch phase {
			case "TLS failure":
				rejectHandshake.Store(true)
			case "recovery":
				rejectHandshake.Store(false)
			case "connection failure":
				server.Close()
			}
			previous := state.LastCheck
			app.certMu.Lock()
			// Simulate the next scheduled interval without waiting two hours.
			app.certs[key].LastCheck = time.Time{}
			if phase != "recovery" {
				// A failed check must also discard any prior hostname mismatch.
				app.certs[key].Mismatch = true
			}
			app.certMu.Unlock()
			app.runDueSSLChecks()
			state = waitForSSLCheck(t, app, config, previous)
			entry := app.sslSnapshot([]SSLCertConfig{config}, time.Now())[0].(map[string]any)
			if phase == "recovery" {
				if state.LastError != "" || state.ExpireTS != server.Certificate().NotAfter.Unix() || state.Mismatch {
					t.Errorf("certificate did not recover: %+v", state)
				}
				if _, hasError := entry["error"]; hasError || entry["expire_days"].(int) <= 0 {
					t.Errorf("recovered snapshot: %#v", entry)
				}
			} else if state.LastError == "" || state.ExpireTS != 0 || state.Mismatch || entry["issuer"] != nil || entry["issuer_cn"] != nil ||
				entry["error"] == nil || entry["expire_ts"] != int64(0) || entry["expire_days"] != 0 || entry["mismatch"] != false {
				t.Errorf("failed check retained a certificate result: state=%+v snapshot=%#v", state, entry)
			}
		})
	}
}

func TestSSLConfigReloadRechecks(t *testing.T) {
	for _, change := range []string{"unchanged reload", "interval", "callback"} {
		t.Run(change, func(t *testing.T) {
			_, doc := sslTestServer(t, nil)
			app := newTestApp(t, doc)
			config := app.runtime.SSLCerts[0]
			key := certKey(config)
			app.runDueSSLChecks()
			before := waitForSSLCheck(t, app, config, time.Time{})
			alarmTime := time.Now()
			app.certMu.Lock()
			app.certs[key].LastAlarm7 = alarmTime
			app.certs[key].LastAlarm3 = alarmTime
			app.certs[key].LastAlarm1 = alarmTime
			app.certs[key].LastAlarmMismatch = alarmTime
			app.certMu.Unlock()

			if change == "unchanged reload" {
				if apiErr := app.ReloadConfig(); apiErr != nil {
					t.Fatal(apiErr)
				}
			} else {
				updated := app.ConfigSnapshot()
				cert := updated["sslcerts"].([]any)[0].(map[string]any)
				if change == "interval" {
					cert["interval"] = 14400
				} else {
					cert["callback"] = "http://127.0.0.1:1/?message="
				}
				if _, apiErr := app.replaceConfig(updated, ""); apiErr != nil {
					t.Fatal(apiErr)
				}
			}
			state := sslTestState(app, key)
			if !state.LastCheck.IsZero() || state.Checking || state.ExpireTS != 0 || state.Mismatch || state.LastError != "" {
				t.Errorf("reload did not reset the certificate check: %+v", state)
			}
			if state.LastAlarm7 != alarmTime || state.LastAlarm3 != alarmTime || state.LastAlarm1 != alarmTime || state.LastAlarmMismatch != alarmTime {
				t.Errorf("reload reset notification cooldowns: %+v", state)
			}
			app.runDueSSLChecks()
			state = waitForSSLCheck(t, app, config, before.LastCheck)
			if state.ExpireTS == 0 || state.LastError != "" {
				t.Errorf("reload did not publish a fresh result: %+v", state)
			}
		})
	}
}

func TestSSLDiscardInFlightResultAfterConfigChange(t *testing.T) {
	for _, change := range []string{"reload", "remove and readd"} {
		t.Run(change, func(t *testing.T) {
			oldStarted, newStarted := make(chan struct{}), make(chan struct{})
			releaseOld, releaseNew := make(chan struct{}), make(chan struct{})
			var oldOnce, newOnce sync.Once
			unblockOld := func() { oldOnce.Do(func() { close(releaseOld) }) }
			unblockNew := func() { newOnce.Do(func() { close(releaseNew) }) }
			var handshakes atomic.Int32
			_, doc := sslTestServer(t, func(*tls.ClientHelloInfo) (*tls.Config, error) {
				switch handshakes.Add(1) {
				case 1:
					close(oldStarted)
					<-releaseOld
				case 2:
					close(newStarted)
					<-releaseNew
				}
				return nil, nil
			})
			// Unblock handshakes before httptest.Server cleanup, including failures.
			t.Cleanup(unblockOld)
			t.Cleanup(unblockNew)
			app := newTestApp(t, doc)
			config := app.runtime.SSLCerts[0]
			key := certKey(config)
			app.certMu.Lock()
			oldState := app.certs[key]
			oldState.Checking = true
			app.certMu.Unlock()
			oldDone := make(chan struct{})
			go func() {
				app.executeSSLCheck(key, oldState)
				close(oldDone)
			}()
			await := func(channel <-chan struct{}) {
				t.Helper()
				select {
				case <-channel:
				case <-time.After(2 * time.Second):
					t.Fatal("certificate handshake did not reach the expected stage")
				}
			}
			await(oldStarted)
			if change == "reload" {
				if apiErr := app.ReloadConfig(); apiErr != nil {
					t.Fatal(apiErr)
				}
			} else {
				withoutCert := app.ConfigSnapshot()
				withoutCert["sslcerts"] = []any{}
				if _, apiErr := app.replaceConfig(withoutCert, ""); apiErr != nil {
					t.Fatal(apiErr)
				}
				if _, apiErr := app.replaceConfig(doc, ""); apiErr != nil {
					t.Fatal(apiErr)
				}
			}
			app.runDueSSLChecks()
			await(newStarted)
			unblockOld()
			await(oldDone)
			state := sslTestState(app, key)
			if !state.Checking || !state.LastCheck.IsZero() || state.ExpireTS != 0 || state.Mismatch || state.LastError != "" {
				t.Errorf("old check changed the new in-flight state: %+v", state)
			}
			unblockNew()
			state = waitForSSLCheck(t, app, config, time.Time{})
			if state.ExpireTS == 0 || state.LastError != "" {
				t.Errorf("new check did not publish its result: %+v", state)
			}
		})
	}
}

func TestCertificateCheckAndSnapshot(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var current atomic.Pointer[tls.Config]
	_, doc := sslTestServer(t, func(*tls.ClientHelloInfo) (*tls.Config, error) { return current.Load(), nil })
	app := newTestApp(t, doc)
	key := certKey(app.runtime.SSLCerts[0])
	now := time.Now()
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour),
		Subject: pkix.Name{Organization: []string{"Site owner"}}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
	}
	for _, tc := range []struct {
		org, cn            string
		wantIssuer, wantCN any // Absent snapshot fields read as nil.
		mismatch           bool
	}{
		{"Example CA", "Intermediate 1", "Example CA", "Intermediate 1", false},
		{"", "CN-only CA", "CN-only CA", nil, false},
		{"Example CA", "Example CA", "Example CA", nil, false},
		{"", "", nil, nil, false},
		{"Rotated CA", "Intermediate 2", "Rotated CA", "Intermediate 2", true},
	} {
		if tc.mismatch {
			leaf.IPAddresses = nil
		}
		parent := &x509.Certificate{Subject: pkix.Name{CommonName: tc.cn}}
		if tc.org != "" {
			parent.Subject.Organization = []string{tc.org}
		}
		der, err := x509.CreateCertificate(rand.Reader, leaf, parent, pub, priv)
		if err != nil {
			t.Fatal(err)
		}
		current.Store(&tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv}}})
		app.executeSSLCheck(key, app.certs[key])
		entry := app.SnapshotStats()["sslcerts"].([]any)[0].(map[string]any)
		if entry["issuer"] != tc.wantIssuer || entry["issuer_cn"] != tc.wantCN || entry["mismatch"] != tc.mismatch || entry["expire_ts"] != leaf.NotAfter.Unix() {
			t.Errorf("certificate issuer %v, snapshot: %#v", parent.Subject, entry)
		}
	}
}

func TestCertificateDaysLeftAtExpiry(t *testing.T) {
	now := time.Unix(1700000000, 0)
	for seconds, want := range map[int64]int{-86400: -1, -1: 0, 0: 0, 1: 1, 43200: 1, 86400: 1, 86401: 2, 7 * 86400: 7} {
		if got := certificateDaysLeft(now.Unix()+seconds, now); got != want {
			t.Errorf("%d seconds remaining: got %d days, want %d", seconds, got, want)
		}
	}
}

func TestSSLExpiryCooldownSurvivesRestart(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour),
		NotAfter: now.Add(48 * time.Hour), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	target := httptest.NewUnstartedServer(http.NotFoundHandler())
	target.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv}}}
	target.StartTLS()
	defer target.Close()
	var calls atomic.Int32
	callback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer callback.Close()
	doc := minimalTestConfig()
	doc["sslcerts"] = []any{map[string]any{"name": "local", "domain": "127.0.0.1",
		"port": target.Listener.Addr().(*net.TCPAddr).Port, "callback": callback.URL + "?message="}}
	app := newTestApp(t, doc)
	key := certKey(app.runtime.SSLCerts[0])
	app.executeSSLCheck(key, app.certs[key])
	if calls.Load() != 1 || app.certs[key].LastAlarm3.IsZero() {
		t.Fatal("first expiry notification was not delivered")
	}
	// Open the last durable snapshot before any graceful shutdown or periodic flush.
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	state := restarted.certs[key]
	restarted.executeSSLCheck(key, state)
	if calls.Load() != 1 || state.ExpireTS != cert.NotAfter.Unix() {
		t.Fatal("restart repeated the notification or skipped the new TLS check")
	}
	state.LastAlarm3 = now.Add(-21 * time.Hour)
	restarted.executeSSLCheck(key, state)
	if calls.Load() != 2 {
		t.Fatal("the next notification was not delivered after cooldown")
	}
}

func TestDuplicateCertificateJobsKeepSeparateCooldowns(t *testing.T) {
	var first, second atomic.Int32
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/first":
			first.Add(1)
		case "/second":
			second.Add(1)
		default:
			t.Errorf("unexpected callback %s", r.URL.Path)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer receiver.Close()
	_, doc := sslTestServer(t, nil)
	one := doc["sslcerts"].([]any)[0].(map[string]any)
	one["domain"], one["callback"] = "localhost", receiver.URL+"/first?message="
	two := maps.Clone(one)
	two["interval"], two["callback"] = 60, receiver.URL+"/second?message="
	app := newTestApp(t, doc)
	check := func(app *App, wantFirst, wantSecond int32) {
		t.Helper()
		if len(app.certs) != len(app.runtime.SSLCerts) {
			t.Fatal("certificate jobs were collapsed")
		}
		for key, state := range app.certs {
			app.executeSSLCheck(key, state)
			if !state.Mismatch || state.LastError != "" {
				t.Fatalf("expected a local hostname mismatch, got %+v", state)
			}
		}
		if first.Load() != wantFirst || second.Load() != wantSecond {
			t.Fatalf("calls = %d/%d, want %d/%d", first.Load(), second.Load(), wantFirst, wantSecond)
		}
	}
	change := func(app *App, records ...any) {
		t.Helper()
		doc["sslcerts"] = records
		if _, err := app.replaceConfig(doc, ""); err != nil {
			t.Fatal(err)
		}
	}
	check(app, 1, 0)
	change(app, one, two)
	check(app, 1, 1)
	keys := app.runtime.SSLCerts
	if keys[0].Interval != 7200 || keys[1].Interval != 60 {
		t.Fatal("independent check intervals not retained")
	}
	app.certs[certKey(keys[0])].LastAlarmMismatch = time.Now().Add(-25 * time.Hour)
	change(app, two, one)
	restarted, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	check(restarted, 2, 1)
	change(restarted, one)
	check(restarted, 2, 1)
	change(restarted, one, one)
	check(restarted, 3, 1)
}

func TestLegacyDuplicateCertificateCooldown(t *testing.T) {
	_, doc := sslTestServer(t, nil)
	one := doc["sslcerts"].([]any)[0].(map[string]any)
	two := maps.Clone(one)
	two["interval"] = 30
	doc["sslcerts"] = []any{one, two}
	app := newTestApp(t, doc)
	jobs := app.runtime.SSLCerts
	old := certAlarmTimes{LastAlarm7: time.Now()}
	app.restoreSSLAlarms(map[string]certAlarmTimes{certBaseKey(jobs[0]): old})
	if !app.certs[certKey(jobs[0])].LastAlarm7.IsZero() || app.certs[certKey(jobs[1])].LastAlarm7 != old.LastAlarm7 {
		t.Fatal("only the last job used to run and should inherit the legacy cooldown")
	}
}

func TestCertificateCooldownWhenSiblingRemovedOffline(t *testing.T) {
	_, doc := sslTestServer(t, nil)
	one := doc["sslcerts"].([]any)[0].(map[string]any)
	two := maps.Clone(one)
	two["interval"] = 30
	doc["sslcerts"] = []any{one, two}
	app := newTestApp(t, doc)
	job := app.runtime.SSLCerts[1]
	want := time.Now().UTC()
	app.certs[certKey(job)].LastAlarm7 = want
	app.Close()
	doc["sslcerts"] = []any{two}
	if err := writeConfig(app.opts.ConfigPath, doc); err != nil {
		t.Fatal(err)
	}
	fresh, err := NewApp(app.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if !fresh.certs[certBaseKey(job)].LastAlarm7.Equal(want) {
		t.Fatal("offline edit discarded the remaining certificate job's notification cooldown")
	}
}

func TestCallbackDelivery(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		if request.Method != http.MethodPost || request.URL.Query().Get("message") == "" {
			t.Errorf("unexpected callback request: %s %s", request.Method, request.URL.String())
		}
		w.WriteHeader(204)
	}))
	defer server.Close()
	doc := minimalTestConfig()
	doc["watchdog"] = []any{map[string]any{
		"name": "cpu", "rule": "cpu>90", "interval": 60, "callback": server.URL + "?message=",
	}}
	app := newTestApp(t, doc)
	app.nodeMu.Lock()
	node := app.nodes["s01"]
	node.Connected = true
	node.Stats = AgentStats{CPU: 99}
	node.HasUpdate = true
	app.nodeMu.Unlock()
	app.evaluateWatchdogs("s01", false)
	eventually(t, time.Second, func() bool { return calls.Load() == 1 })
	app.evaluateWatchdogs("s01", false)
	time.Sleep(30 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("watchdog cooldown failed: calls=%d", calls.Load())
	}
}
