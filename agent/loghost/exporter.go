package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var journalCursor = regexp.MustCompile(`^[A-Za-z0-9;=]{1,256}$`)

func peerUID(conn *net.UnixConn) (uint32, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *syscall.Ucred
	var socketErr error
	err = raw.Control(func(fd uintptr) {
		cred, socketErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	})
	if err != nil {
		return 0, err
	}
	if socketErr != nil {
		return 0, socketErr
	}
	return cred.Uid, nil
}

func serve(cfg config, kind string) error {
	if err := trusted(filepath.Join(root, kind), true); err != nil {
		return err
	}
	if err := trusted("/run", true); err != nil {
		return err
	}
	dir := "/run/servomon-logs-" + kind
	if err := os.Mkdir(dir, 0755); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	if err := trusted(dir, true); err != nil {
		return err
	}
	path := filepath.Join(dir, "reader.sock")
	if stat, err := os.Lstat(path); err == nil {
		if stat.Mode()&os.ModeSocket == 0 {
			return errors.New("unexpected exporter socket path")
		}
		if conn, err := net.DialTimeout("unix", path, time.Second); err == nil {
			conn.Close()
			return errors.New("exporter already running")
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := os.Chown(path, 0, cfg.GID); err != nil {
		return err
	}
	if err := os.Chmod(path, 0660); err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go func() { <-ctx.Done(); _ = listener.Close() }()
	limit := make(chan struct{}, 64)
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		uid, err := peerUID(conn)
		if err != nil || uid != cfg.UID {
			_ = conn.Close()
			continue
		}
		select {
		case limit <- struct{}{}:
			go func() {
				defer func() { _ = conn.Close(); <-limit }()
				handlePeer(ctx, conn, kind)
			}()
		default:
			_ = conn.Close()
		}
	}
}

func handlePeer(parent context.Context, conn *net.UnixConn, kind string) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	input := bufio.NewReaderSize(conn, 512)
	line, err := input.ReadSlice('\n')
	if err != nil {
		return
	}
	parts := strings.Fields(string(line))
	status := func(state string) error {
		_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
		_, err := io.WriteString(conn, state+"\n")
		return err
	}
	if len(parts) == 3 && parts[0] == "REVOKE" {
		// The collector may surrender an existing capability, never create
		// or widen one. This does not contact the engine, journal or server.
		err := editGrants(kind, func(dir string) error {
			g, err := readGrant(kind, parts[1])
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			if err != nil || g.Enrollment != parts[2] {
				return errors.New("invalid revocation")
			}
			return erase(dir, g.Handle)
		})
		if err != nil {
			_ = status("DENIED")
		} else {
			_ = status("OK")
		}
		return
	}
	if len(parts) != 6 || parts[0] != "OPEN" || !container.MatchString(parts[2]) ||
		(parts[4] != "-" && (kind != "journal" || !journalCursor.MatchString(parts[4]))) {
		_ = status("DENIED")
		return
	}
	g, err := readGrant(kind, parts[1])
	if err != nil || parts[2] != g.Enrollment || g.Deadline > 0 && time.Now().UnixMilli() >= g.Deadline {
		_ = status("DENIED")
		return
	}
	since, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil || since < 0 || since > time.Now().Add(time.Second).UnixNano() {
		_ = status("DENIED")
		return
	}
	since = max(since, g.Created*1e6)
	lease := func(raw string) (time.Time, bool) {
		requested, err := strconv.ParseInt(raw, 10, 64)
		now := time.Now()
		if err != nil || requested <= now.UnixMilli() {
			return time.Time{}, false
		}
		remaining := min(requested-now.UnixMilli(), int64(60_000))
		if g.Deadline > 0 {
			remaining = min(remaining, g.Deadline-now.UnixMilli())
		}
		return now.Add(time.Duration(remaining) * time.Millisecond), remaining > 0
	}
	deadline, valid := lease(parts[5])
	if !valid {
		_ = status("DENIED")
		return
	}
	_ = conn.SetReadDeadline(deadline)
	// Reading the next renewal is also the lease timer. EOF, timeout and
	// malformed input all close the upstream reader. No upstream commands.
	go func() {
		defer cancel()
		for {
			line, err := input.ReadSlice('\n')
			if err != nil {
				return
			}
			fields := strings.Fields(string(line))
			if len(fields) != 2 || fields[0] != "RENEW" {
				return
			}
			next, ok := lease(fields[1])
			if !ok || time.Now().After(deadline) {
				return
			}
			deadline = next
			_ = conn.SetReadDeadline(deadline)
		}
	}()
	grantPath := filepath.Join(root, kind, g.Handle+".json")
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		defer conn.Close()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_, err := os.Lstat(grantPath)
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	opened := false
	open := func() error {
		opened = true
		return status("OK")
	}
	encoder := json.NewEncoder(conn)
	encoder.SetEscapeHTML(false)
	write := func(record any) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := os.Lstat(grantPath); err != nil {
			cancel()
			return err
		}
		_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
		return encoder.Encode(record)
	}
	failure := ""
	if kind == "docker" {
		failure = followDocker(ctx, g, since, open, func(record dockerLine) error { return write(record) })
	} else {
		failure = followJournal(ctx, g, since, parts[4], open, func() error { return status("GAP") }, write)
	}
	if failure != "" && ctx.Err() == nil {
		if opened {
			failure = "ERROR"
		}
		_ = status(failure)
	}
}
