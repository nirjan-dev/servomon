// servomon-log-host is the restricted install's host-admin CLI and scoped Unix
// exporter. It never loads the agent environment, code, credentials or policy.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	root           = "/etc/servomon-logs"
	configPath     = root + "/install.json"
	helper         = "/usr/local/libexec/servomon-log-host"
	agent          = "/opt/servomon-agent/servomon-agent"
	stateDir       = "/var/lib/servomon-agent"
	maxSources     = 1000
	maxGrants      = 256
	maxMessage     = 8192
	sessionMinutes = 15
)

var (
	engineID   = regexp.MustCompile(`^[A-Za-z0-9:-]{1,128}$`)
	container  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	machine    = regexp.MustCompile(`^[0-9a-f]{32}$`)
	unit       = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,128}\.service$`)
	uuid       = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	processEnv = []string{"PATH=/usr/bin:/bin", "LANG=C", "LC_ALL=C", "SYSTEMD_PAGER=cat", "SYSTEMD_COLORS=0"}
)

type config struct {
	UID         uint32 `json:"uid"`
	GID         int    `json:"gid"`
	Destination string `json:"destination"`
}

type source struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	Name        string `json:"name"`
	State       string `json:"state"`
	Engine      string `json:"engine"`
	ContainerID string `json:"containerId"`
}

type grant struct {
	Handle     string `json:"handle"`
	Source     source `json:"source"`
	Request    string `json:"request"`
	Enrollment string `json:"enrollment"`
	Decision   string `json:"decision"`
	Created    int64  `json:"created"`
	Deadline   int64  `json:"deadline,omitempty"`
}

func validUnit(name string) bool {
	return unit.MatchString(name) && !strings.HasSuffix(name, "@.service")
}

func sourceID(id string) (string, string, string) {
	kind, rest, _ := strings.Cut(id, ":")
	engine, target, _ := strings.Cut(rest, "/")
	if kind == "docker" && engineID.MatchString(engine) && container.MatchString(target) ||
		kind == "journal" && machine.MatchString(engine) && validUnit(target) {
		return kind, engine, target
	}
	return "", "", ""
}

func knownKind(kind string) bool { return kind == "docker" || kind == "journal" }

func canonicalDestination(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		(u.Scheme != "http" && u.Scheme != "https") || strings.ContainsAny(raw, "\t\r\n \\%") {
		return ""
	}
	u.Host = strings.ToLower(u.Host)
	if u.Scheme == "https" && u.Port() == "443" || u.Scheme == "http" && u.Port() == "80" {
		name := u.Hostname()
		if strings.Contains(name, ":") {
			name = "[" + name + "]"
		}
		u.Host = name
	}
	return strings.TrimRight(u.String(), "/")
}

// All control files live in directories provisioned by the root installer. An
// unsafe mode/owner is a refusal, not an opportunity to follow another path.
func trusted(path string, dir bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Sys().(*syscall.Stat_t).Uid != 0 || info.Mode().Perm()&0022 != 0 ||
		(dir && !info.IsDir()) || (!dir && !info.Mode().IsRegular()) {
		return fmt.Errorf("unsafe owner, mode or type: %s", path)
	}
	return nil
}

func readJSON(path string, limit int64, dest any) error {
	if err := trusted(path, false); err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	body, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return err
	}
	if int64(len(body)) > limit {
		return errors.New("oversized local control file")
	}
	return json.Unmarshal(body, dest)
}

func saveJSON(path string, value any, gid int, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".new-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	err = json.NewEncoder(tmp).Encode(value)
	if err == nil {
		err = tmp.Chown(0, gid)
	}
	if err == nil {
		err = tmp.Chmod(mode)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func loadConfig() (config, error) {
	var cfg config
	if err := trusted(root, true); err != nil {
		return cfg, err
	}
	if err := readJSON(configPath, 4096, &cfg); err != nil {
		return cfg, err
	}
	if cfg.UID == 0 || cfg.GID <= 0 || cfg.Destination == "" || canonicalDestination(cfg.Destination) != cfg.Destination {
		return cfg, errors.New("invalid restricted install configuration")
	}
	return cfg, nil
}

func configure(args []string) error {
	if len(args) != 3 {
		return errors.New("configure expects UID, GID, and destination")
	}
	if err := trusted(root, true); err != nil {
		return err
	}
	uid, _ := strconv.ParseUint(args[0], 10, 32)
	gid, _ := strconv.Atoi(args[1])
	dest := canonicalDestination(args[2])
	if uid == 0 || gid <= 0 || dest == "" {
		return errors.New("invalid restricted identity or destination")
	}
	cfg := config{UID: uint32(uid), GID: gid, Destination: dest}
	if old, err := loadConfig(); err == nil {
		if old != cfg {
			return errors.New("restricted identity or destination changed; reinstall explicitly before moving an enrollment")
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return saveJSON(configPath, cfg, 0, 0644)
}

func confirm(text string) bool {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return false
	}
	defer tty.Close()
	fmt.Fprint(tty, text+"\nContinue? [yes/N] ")
	answer, err := bufio.NewReaderSize(tty, 64).ReadSlice('\n')
	return err == nil && strings.TrimSpace(string(answer)) == "yes"
}

func command(ctx context.Context, executable string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.Env = processEnv
	cmd.Dir = "/"
	return cmd
}

func resolve(ctx context.Context, id string) (source, error) {
	kind, _, _ := sourceID(id)
	if kind == "" {
		return source{}, errors.New("invalid exact source ID (protected journal supports service units only)")
	}
	all, err := inventory(ctx, kind)
	if err != nil {
		return source{}, err
	}
	for _, candidate := range all {
		if candidate.ID == id {
			return candidate, nil
		}
	}
	return source{}, errors.New("exact local source is no longer available")
}

func readGrant(kind, handle string) (grant, error) {
	var g grant
	if !uuid.MatchString(handle) {
		return g, errors.New("invalid handle")
	}
	err := readJSON(filepath.Join(root, kind, handle+".json"), 8192, &g)
	k, engine, target := sourceID(g.Source.ID)
	if err == nil && (g.Handle != handle || k != kind || engine != g.Source.Engine || target != g.Source.ContainerID ||
		g.Source.Kind != kind || !container.MatchString(g.Enrollment) || !uuid.MatchString(g.Request) || g.Created <= 0 ||
		!(g.Decision == "reusable" && g.Deadline == 0 || g.Decision == "session" && g.Deadline > g.Created &&
			g.Deadline-g.Created <= int64(sessionMinutes*time.Minute/time.Millisecond))) {
		err = errors.New("invalid grant")
	}
	return g, err
}

func editGrants(kind string, update func(dir string) error) error {
	dir := filepath.Join(root, kind)
	if err := trusted(dir, true); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDONLY|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	return update(dir)
}

func erase(dir, handle string) error {
	err := os.Remove(filepath.Join(dir, handle+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func cleanGrants(dir, kind, id string) (int, error) {
	files, err := os.ReadDir(dir)
	if err != nil {
		return 0, err
	}
	count := 0
	for _, file := range files {
		handle, ok := strings.CutSuffix(file.Name(), ".json")
		if !ok {
			continue
		}
		g, err := readGrant(kind, handle)
		if err != nil {
			return 0, err
		}
		if g.Source.ID == id || g.Deadline > 0 && g.Deadline <= time.Now().UnixMilli() {
			if err := erase(dir, handle); err != nil {
				return 0, err
			}
		} else {
			count++
		}
	}
	return count, nil
}

func approve(cfg config, args []string) error {
	if len(args) != 4 || !uuid.MatchString(args[1]) || !container.MatchString(args[2]) || (args[3] != "session" && args[3] != "reusable") {
		return errors.New("usage: servomon-log-host grant SOURCE REQUEST-UUID ENROLLMENT-FINGERPRINT session|reusable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	s, err := resolve(ctx, args[0])
	cancel()
	if err != nil {
		return err
	}
	what := "Docker stdout and stderr"
	if s.Kind == "journal" {
		what = "journal messages attributed to this exact service (not manager messages about it), timestamps, boot, priority and message IDs"
	}
	when := "one Debug session, up to 15 minutes from this approval; no later permission"
	if args[3] == "reusable" {
		when = "reusable: future Debug (up to 4 hours) or Always; starts Off"
	}
	if !confirm(fmt.Sprintf("Protected log grant for %q (%s)\nOutput: %s\nDestination: %s; all its operators can read retained logs (up to 24 hours).\nEnrollment fingerprint: %s\nLocal reader: uid %d on this machine. Duration: %s.\nThis starts the scoped local exporter for %s.", s.Name, s.ID, what, cfg.Destination, args[2], cfg.UID, when, s.Kind)) {
		return errors.New("grant cancelled; nothing changed")
	}
	ctx, cancel = context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	current, err := resolve(ctx, s.ID)
	if err != nil || current.Name != s.Name {
		return errors.New("source changed since preview; nothing changed")
	}
	if err := command(ctx, "/usr/bin/systemctl", "enable", "--now", "servomon-log-exporter@"+s.Kind+".service").Run(); err != nil {
		return errors.New("cannot start scoped exporter; nothing changed")
	}
	g := grant{Source: current, Request: args[1], Enrollment: args[2], Decision: args[3], Created: time.Now().UnixMilli()}
	// Handles are random, not a source ID or the web approval request.
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		return err
	}
	g.Handle = fmt.Sprintf("%x-%x-%x-%x-%x", token[:4], token[4:6], token[6:8], token[8:10], token[10:])
	if g.Decision == "session" {
		g.Deadline = g.Created + int64(sessionMinutes*time.Minute/time.Millisecond)
	}
	err = editGrants(s.Kind, func(dir string) error {
		count, err := cleanGrants(dir, s.Kind, s.ID)
		if err != nil {
			return err
		}
		if count >= maxGrants {
			return errors.New("too many protected sources; revoke an existing source first")
		}
		return saveJSON(filepath.Join(dir, g.Handle+".json"), g, cfg.GID, 0640)
	})
	if err == nil {
		fmt.Println("Protected reader authorized locally. Finish the waiting Servomon review; no credentials are passed to this helper.")
	}
	return err
}

func scan(cfg config, kind string) error {
	if !knownKind(kind) {
		return errors.New("choose docker or journal")
	}
	if !confirm(fmt.Sprintf("Inspect protected %s metadata once (source IDs, names and state only). Results stay local. No ongoing read access or sharing is granted.", kind)) {
		return errors.New("scan cancelled; nothing changed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	found, err := inventory(ctx, kind)
	if err != nil {
		return err
	}
	if err := saveJSON(filepath.Join(root, "scan-"+kind+".json"), found, cfg.GID, 0640); err != nil {
		return err
	}
	for _, s := range found {
		fmt.Printf("%s\t%s\t%s\n", s.Name, s.State, s.ID)
	}
	fmt.Println("One-time metadata snapshot: nothing was shared or uploaded. As the service user, list only an exact ID with: servomon-agent logs share SOURCE --list-only")
	return nil
}

func launch(args []string) error {
	if len(args) == 4 && args[0] == "logs" && args[1] == "scan" && args[2] == "--protected" && knownKind(args[3]) {
		if os.Geteuid() == 0 {
			return admin([]string{"scan", args[3]})
		}
		cfg, err := loadConfig()
		if err != nil {
			return err
		}
		if uint32(os.Geteuid()) == cfg.UID {
			return errors.New("protected scans require the host administrator, not the restricted service account")
		}
		if !confirm("Request sudo for a one-time protected " + args[3] + " metadata scan; no log contents will be read or published.") {
			return errors.New("scan cancelled; sudo was not run")
		}
		return syscall.Exec("/usr/bin/sudo", []string{"sudo", "--", helper, "scan", args[3]}, processEnv)
	}
	if os.Geteuid() == 0 {
		return errors.New("do not run the agent as root; run logs commands as servomon-agent or use the host-admin helper for protected operations")
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	if uint32(os.Geteuid()) == cfg.UID {
		if err := os.Chdir(stateDir); err != nil {
			return err
		}
	}
	if _, err := os.Stat("/opt/servomon-agent/ca.crt"); err == nil {
		_ = os.Setenv("DENO_CERT", "/opt/servomon-agent/ca.crt")
	}
	return syscall.Exec(agent, append([]string{agent}, args...), os.Environ())
}

func admin(args []string) error {
	if len(args) == 0 || os.Geteuid() != 0 {
		return errors.New("host administrator required (scan, grant, revoke)")
	}
	if args[0] == "configure" {
		return configure(args[1:])
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	if os.Getenv("SUDO_UID") == strconv.FormatUint(uint64(cfg.UID), 10) {
		return errors.New("refusing privileged operations from the restricted service account")
	}
	switch args[0] {
	case "check-install":
		if len(args) == 4 && args[1] == strconv.FormatUint(uint64(cfg.UID), 10) && args[2] == strconv.Itoa(cfg.GID) {
			if args[3] == "" || canonicalDestination(args[3]) == cfg.Destination {
				return nil
			}
			return errors.New("restricted destination mismatch; moving a collector requires a clean enrollment")
		}
		return errors.New("restricted collector identity differs from the installed profile")
	case "scan":
		if len(args) == 2 {
			return scan(cfg, args[1])
		}
	case "grant":
		return approve(cfg, args[1:])
	case "revoke":
		if len(args) == 2 {
			kind, _, _ := sourceID(args[1])
			if kind == "" {
				return errors.New("invalid exact source ID")
			}
			if !confirm("Revoke this exact protected source and close its open readers: " + args[1]) {
				return errors.New("revocation cancelled; nothing changed")
			}
			return editGrants(kind, func(dir string) error { _, err := cleanGrants(dir, kind, args[1]); return err })
		}
	case "serve":
		if len(args) == 2 && knownKind(args[1]) {
			return serve(cfg, args[1])
		}
	}
	return errors.New("invalid protected log operation")
}

func main() {
	run := admin
	if filepath.Base(os.Args[0]) == "servomon-agent" {
		run = launch
	}
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "servomon logs:", err)
		os.Exit(1)
	}
}
