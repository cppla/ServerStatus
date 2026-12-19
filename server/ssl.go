package main

import (
	"crypto/sha256"
	"crypto/tls"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type CertState struct {
	certAlarmTimes
	certificateResult
	Config    SSLCertConfig
	LastError string
	LastCheck time.Time
	Checking  bool
}

type certificateResult struct {
	ExpireTS int64
	Mismatch bool
	Issuer   string
	IssuerCN string
}

type certAlarmTimes struct {
	LastAlarm7        time.Time `json:"seven_days,omitzero"`
	LastAlarm3        time.Time `json:"three_days,omitzero"`
	LastAlarm1        time.Time `json:"one_day,omitzero"`
	LastAlarmMismatch time.Time `json:"mismatch,omitzero"`
}

func (a *App) sslAlarmSnapshot() map[string]certAlarmTimes {
	a.certMu.RLock()
	defer a.certMu.RUnlock()
	saved := make(map[string]certAlarmTimes)
	for key, state := range a.certs {
		if state.certAlarmTimes != (certAlarmTimes{}) {
			saved[key] = state.certAlarmTimes
		}
	}
	return saved
}

func (a *App) restoreSSLAlarms(saved map[string]certAlarmTimes) {
	a.certMu.Lock()
	defer a.certMu.Unlock()
	// Old snapshots kept only the last job for a duplicate endpoint.
	legacy := make(map[string]string)
	for _, config := range a.runtime.SSLCerts {
		if config.jobSuffix != "" {
			legacy[certBaseKey(config)] = certKey(config)
		}
	}
	for key, state := range a.certs {
		alarms, ok := saved[key]
		if !ok && state.Config.jobSuffix == "" {
			// A sibling may have been removed in the file while stopped.
			alarms, ok = saved[key+duplicateCertSuffix(state.Config, 0)]
		}
		if !ok && legacy[certBaseKey(state.Config)] == key {
			alarms, ok = saved[certBaseKey(state.Config)]
		}
		if ok {
			state.certAlarmTimes = alarms
		}
	}
}

func certBaseKey(config SSLCertConfig) string {
	return fmt.Sprintf("%s\x00%s\x00%d", config.Name, config.Domain, config.Port)
}

func certKey(config SSLCertConfig) string {
	return certBaseKey(config) + config.jobSuffix
}

func duplicateCertSuffix(c SSLCertConfig, index int) string {
	return fmt.Sprintf("\x00%x:%d:%d", sha256.Sum256([]byte(c.Callback)), c.Interval, index)
}

// Preserve existing single-job keys and keep duplicate destinations distinct
// across reordering. Do not copy callback URLs into the stats file.
func assignCertJobs(configs []SSLCertConfig) {
	count := make(map[string]int)
	for _, config := range configs {
		count[certBaseKey(config)]++
	}
	occurrences := make(map[SSLCertConfig]int)
	for i := range configs {
		configs[i].jobSuffix = ""
		c := configs[i]
		if count[certBaseKey(c)] > 1 {
			configs[i].jobSuffix = duplicateCertSuffix(c, occurrences[c])
			occurrences[c]++
		}
	}
}

// When a job gains or loses siblings, its previous key is the one for
// the other representation. Only the first identical job inherits it.
func (a *App) previousCert(config SSLCertConfig) *CertState {
	if state := a.certs[certKey(config)]; state != nil {
		return state
	}
	first := duplicateCertSuffix(config, 0)
	if config.jobSuffix == "" {
		return a.certs[certBaseKey(config)+first]
	}
	if config.jobSuffix == first {
		config.jobSuffix = ""
		if state := a.certs[certKey(config)]; state != nil && state.Config == config {
			return state
		}
	}
	return nil
}

func (a *App) reconcileCerts(configs []SSLCertConfig) {
	a.certMu.Lock()
	defer a.certMu.Unlock()
	next := make(map[string]*CertState, len(configs))
	for _, config := range configs {
		key := certKey(config)
		// A reload requests a fresh check, even when the config is unchanged.
		// Replace the state so an in-flight check cannot publish an old result.
		state := &CertState{Config: config}
		if existing := a.previousCert(config); existing != nil {
			state.certAlarmTimes = existing.certAlarmTimes
		}
		next[key] = state
	}
	a.certs = next
}

func (a *App) sslLoop() {
	a.runDueSSLChecks()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
			a.runDueSSLChecks()
		}
	}
}

func (a *App) runDueSSLChecks() {
	now := time.Now()
	type dueCheck struct {
		key   string
		state *CertState
	}
	due := make([]dueCheck, 0)
	a.certMu.Lock()
	for key, state := range a.certs {
		interval := secondsDuration(state.Config.Interval)
		if !state.Checking && (state.LastCheck.IsZero() || now.Sub(state.LastCheck) >= interval) {
			state.Checking = true
			due = append(due, dueCheck{key: key, state: state})
		}
	}
	a.certMu.Unlock()
	for _, check := range due {
		go a.executeSSLCheck(check.key, check.state)
	}
}

func (a *App) executeSSLCheck(key string, state *CertState) {
	config := state.Config
	result, err := checkCertificate(config)
	now := time.Now()
	var alerts []string

	a.certMu.Lock()
	if a.certs[key] != state {
		a.certMu.Unlock()
		return
	}
	state.Checking = false
	state.LastCheck = now
	state.certificateResult = result
	if err != nil {
		state.LastError = err.Error()
		a.certMu.Unlock()
		return
	}
	state.LastError = ""
	if config.Callback != "" && result.Mismatch && (state.LastAlarmMismatch.IsZero() || now.Sub(state.LastAlarmMismatch) >= 24*time.Hour) {
		state.LastAlarmMismatch = now
		alerts = append(alerts, fmt.Sprintf("【SSL证书域名不匹配】%s(%s) 证书域名与配置不一致", config.Name, config.Domain))
	}
	days := certificateDaysLeft(result.ExpireTS, now)
	if config.Callback != "" {
		var lastAlarm *time.Time
		switch {
		case days <= 7 && days > 3:
			lastAlarm = &state.LastAlarm7
		case days <= 3 && days > 1:
			lastAlarm = &state.LastAlarm3
		case days <= 1:
			lastAlarm = &state.LastAlarm1
		}
		if lastAlarm != nil && (lastAlarm.IsZero() || now.Sub(*lastAlarm) >= 20*time.Hour) {
			*lastAlarm = now
			expire := time.Unix(result.ExpireTS, 0).UTC().Format("2006-01-02 15:04:05")
			var message string
			if days <= 0 {
				message = fmt.Sprintf("【SSL证书提醒】%s(%s) 已于 %s UTC 到期", config.Name, config.Domain, expire)
			} else {
				message = fmt.Sprintf("【SSL证书提醒】%s(%s) 将在 %d 天内(%s UTC) 到期", config.Name, config.Domain, days, expire)
			}
			alerts = append(alerts, message)
		}
	}
	a.certMu.Unlock()

	if len(alerts) > 0 {
		if err := a.PersistStats(); err != nil {
			a.logger.Printf("persist SSL notification cooldown for %q: %v", config.Name, err)
		}
	}
	for _, message := range alerts {
		if err := a.sendCallback(config.Callback, message, "ServerStatusSSL"); err != nil {
			a.logger.Printf("SSL certificate %q callback: %v", config.Name, err)
		}
	}
}

func checkCertificate(config SSLCertConfig) (certificateResult, error) {
	host, err := certificateHost(config.Domain)
	if err != nil {
		return certificateResult{}, err
	}
	address := net.JoinHostPort(host, strconv.Itoa(config.Port))
	dialer := &net.Dialer{Timeout: 6 * time.Second}
	connection, err := tls.DialWithDialer(dialer, "tcp", address, &tls.Config{
		ServerName:         host,
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, // VerifyHostname below preserves the legacy chain-independent check.
	})
	if err != nil {
		return certificateResult{}, err
	}
	defer connection.Close()
	certificates := connection.ConnectionState().PeerCertificates
	if len(certificates) == 0 {
		return certificateResult{}, fmt.Errorf("server returned no certificate")
	}
	leaf := certificates[0]
	commonName := strings.TrimSpace(leaf.Issuer.CommonName)
	issuer := commonName
	for _, organization := range leaf.Issuer.Organization {
		if org := strings.TrimSpace(organization); org != "" {
			issuer = org
			break
		}
	}
	return certificateResult{
		ExpireTS: leaf.NotAfter.Unix(), Mismatch: leaf.VerifyHostname(host) != nil,
		Issuer: issuer, IssuerCN: commonName,
	}, nil
}

func certificateHost(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("domain is empty")
	}
	if parsed, err := url.Parse(raw); err == nil && parsed.Hostname() != "" {
		return parsed.Hostname(), nil
	}
	withoutPath := strings.SplitN(raw, "/", 2)[0]
	if host, _, err := net.SplitHostPort(withoutPath); err == nil {
		return strings.Trim(host, "[]"), nil
	}
	host := strings.Trim(withoutPath, "[]")
	if host == "" {
		return "", fmt.Errorf("domain is invalid")
	}
	return host, nil
}

func certificateDaysLeft(expireTS int64, now time.Time) int {
	seconds := expireTS - now.Unix()
	days := int(seconds / 86400)
	if seconds > 0 && seconds%86400 != 0 {
		days++
	}
	return days
}

func (a *App) sslSnapshot(configs []SSLCertConfig, now time.Time) []any {
	a.certMu.RLock()
	defer a.certMu.RUnlock()
	result := make([]any, 0, len(configs))
	for _, config := range configs {
		entry := map[string]any{
			"name": config.Name, "domain": config.Domain, "port": config.Port,
			"expire_ts": int64(0), "expire_days": 0, "mismatch": false,
		}
		if state := a.certs[certKey(config)]; state != nil {
			entry["expire_ts"] = state.ExpireTS
			if state.ExpireTS != 0 {
				entry["expire_days"] = certificateDaysLeft(state.ExpireTS, now)
			}
			entry["mismatch"] = state.Mismatch
			if state.Issuer != "" {
				entry["issuer"] = state.Issuer
			}
			if state.IssuerCN != "" && state.IssuerCN != state.Issuer {
				entry["issuer_cn"] = state.IssuerCN
			}
			if state.LastError != "" {
				entry["error"] = state.LastError
			}
		}
		result = append(result, entry)
	}
	return result
}
