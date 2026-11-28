package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const systemDocker = "/run/docker.sock"
const maxInventoryBytes = 16 << 20

var docker = &http.Client{
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if err := trusted("/run", true); err != nil {
				return nil, err
			}
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", systemDocker)
		},
		DisableKeepAlives:      true,
		DisableCompression:     true,
		ResponseHeaderTimeout:  5 * time.Second,
		MaxResponseHeaderBytes: 16 << 10,
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func dockerGet(ctx context.Context, path string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", "http://docker"+path, nil)
	if err != nil {
		return nil, err
	}
	return docker.Do(req)
}

func dockerJSON(ctx context.Context, path string, out any) error {
	res, err := dockerGet(ctx, path)
	if err != nil {
		return errors.New("cannot reach the local Docker engine")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return errors.New("Docker refused protected inventory")
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxInventoryBytes+1))
	if err != nil || len(body) > maxInventoryBytes {
		return errors.New("protected Docker inventory exceeded its bound")
	}
	return json.Unmarshal(body, out)
}

func dockerIdentity(ctx context.Context) (string, error) {
	var info struct{ ID string }
	if err := dockerJSON(ctx, "/info", &info); err != nil {
		return "", err
	}
	if !engineID.MatchString(info.ID) {
		return "", errors.New("Docker did not report a usable engine ID")
	}
	return info.ID, nil
}

func inventory(ctx context.Context, kind string) ([]source, error) {
	if kind == "docker" {
		return dockerInventory(ctx)
	}
	return journalInventory(ctx)
}

func dockerInventory(ctx context.Context) ([]source, error) {
	engine, err := dockerIdentity(ctx)
	if err != nil {
		return nil, err
	}
	var rows []struct {
		ID    string `json:"Id"`
		Names []string
		State string
	}
	if err := dockerJSON(ctx, "/containers/json?all=1", &rows); err != nil {
		return nil, err
	}
	if len(rows) > maxSources {
		return nil, errors.New("too many local Docker sources for one protected scan")
	}
	found := make([]source, 0, len(rows))
	for _, row := range rows {
		if !container.MatchString(row.ID) {
			continue
		}
		name := row.ID[:12]
		if len(row.Names) > 0 {
			candidate := strings.Map(func(r rune) rune {
				if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
					return -1
				}
				return r
			}, strings.TrimPrefix(row.Names[0], "/"))
			runes := []rune(candidate)
			if len(runes) > 128 {
				runes = runes[:128]
			}
			if len(runes) > 0 {
				name = string(runes)
			}
		}
		state := row.State
		switch state {
		case "created", "running", "paused", "restarting", "removing", "exited", "dead":
		default:
			state = "unknown"
		}
		found = append(found, source{"docker:" + engine + "/" + row.ID, "docker", name, state, engine, row.ID})
	}
	return found, nil
}

func machineID() (string, error) {
	path := "/etc/machine-id"
	file, err := os.Open(path)
	if err != nil {
		return "", errors.New("no local machine ID")
	}
	defer file.Close()
	body, err := io.ReadAll(io.LimitReader(file, 64))
	value := strings.TrimSpace(string(body))
	if err != nil || !machine.MatchString(value) {
		return "", errors.New("invalid local machine ID")
	}
	return value, nil
}

func metadata(ctx context.Context, executable string, args ...string) ([]byte, error) {
	cmd := command(ctx, executable, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	body, err := io.ReadAll(io.LimitReader(stdout, maxInventoryBytes+1))
	if err != nil || len(body) > maxInventoryBytes {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, errors.New("protected journal inventory exceeded its bound")
	}
	return body, cmd.Wait()
}

func journalInventory(ctx context.Context) ([]source, error) {
	id, err := machineID()
	if err != nil {
		return nil, err
	}
	if err := command(ctx, "/usr/bin/journalctl", "--system", "-n", "0", "--no-pager", "--quiet").Run(); err != nil {
		return nil, errors.New("system journal is not available")
	}
	flags := []string{"--type=service", "--plain", "--no-legend", "--no-pager"}
	loaded, loadedErr := metadata(ctx, "/usr/bin/systemctl", append([]string{"list-units", "--all"}, flags...)...)
	files, filesErr := metadata(ctx, "/usr/bin/systemctl", append([]string{"list-unit-files"}, flags...)...)
	if loadedErr != nil && filesErr != nil {
		return nil, errors.New("cannot resolve protected local service units")
	}
	units := make(map[string]string)
	if loadedErr == nil {
		for line := range strings.Lines(string(loaded)) {
			cols := strings.Fields(line)
			if len(cols) < 4 || !validUnit(cols[0]) || cols[1] == "not-found" || cols[1] == "masked" {
				continue
			}
			switch cols[2] {
			case "active", "inactive", "failed", "activating", "deactivating", "reloading":
				units[cols[0]] = cols[2]
			default:
				units[cols[0]] = "unknown"
			}
		}
	}
	if filesErr == nil {
		for line := range strings.Lines(string(files)) {
			cols := strings.Fields(line)
			if len(cols) < 2 || !validUnit(cols[0]) || cols[1] == "alias" || strings.HasPrefix(cols[1], "masked") {
				continue
			}
			if _, ok := units[cols[0]]; !ok {
				units[cols[0]] = "inactive"
			}
		}
	}
	if len(units) > maxSources {
		return nil, errors.New("too many local service units for one protected scan")
	}
	found := make([]source, 0, len(units))
	for target, state := range units {
		found = append(found, source{"journal:" + id + "/" + target, "journal", target, state, id, target})
	}
	return found, nil
}

type dockerLine struct {
	Stream    string `json:"stream"`
	Time      int64  `json:"timeNs,string"`
	Message   string `json:"message"`
	Truncated bool   `json:"truncated"`
}

type boundedLine struct {
	data      []byte
	truncated bool
}

func (line *boundedLine) append(data []byte) {
	n := min(len(data), maxMessage+40-len(line.data))
	line.data = append(line.data, data[:n]...)
	line.truncated = line.truncated || n < len(data)
}

func dockerTimestamp(data []byte) (int, int64) {
	i := bytes.IndexByte(data[:min(32, len(data))], ' ')
	if i < 20 {
		return 0, 0
	}
	t, err := time.Parse(time.RFC3339Nano, string(data[:i]))
	if err != nil || t.UnixNano() < 0 {
		return 0, 0
	}
	return i + 1, t.UnixNano()
}

func (line *boundedLine) flush(stream string, write func(dockerLine) error) error {
	if len(line.data) == 0 {
		return nil
	}
	prefix, timestamp := dockerTimestamp(line.data)
	text := strings.ToValidUTF8(string(bytes.TrimSuffix(line.data[prefix:], []byte{'\r'})), "\uFFFD")
	truncated := line.truncated || len(text) > maxMessage
	if len(text) > maxMessage {
		end := maxMessage
		for !utf8.RuneStart(text[end]) {
			end--
		}
		text = text[:end]
	}
	line.data = line.data[:0]
	line.truncated = false
	return write(dockerLine{stream, timestamp, text, truncated})
}

func (line *boundedLine) ingest(data []byte, stream string, write func(dockerLine) error) error {
	for len(data) > 0 {
		part, more, found := bytes.Cut(data, []byte{'\n'})
		line.append(part)
		if !found {
			break
		}
		if err := line.flush(stream, write); err != nil {
			return err
		}
		data = more
	}
	return nil
}

func followDocker(ctx context.Context, g grant, since int64, open func() error, write func(dockerLine) error) string {
	// A name is never used as a selector. Recheck engine identity on every open.
	engine, err := dockerIdentity(ctx)
	if err != nil {
		return "ERROR"
	}
	if engine != g.Source.Engine {
		return "MISSING"
	}
	path := fmt.Sprintf("/containers/%s/logs?follow=1&stdout=1&stderr=1&timestamps=1&since=%d.%09d", g.Source.ContainerID, since/1e9, since%1e9)
	res, err := dockerGet(ctx, path)
	if err != nil {
		return "ERROR"
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 404:
		return "MISSING"
	case 501:
		return "UNSUPPORTED"
	case 200:
	default:
		return "ERROR"
	}
	if err := open(); err != nil {
		return ""
	}
	send := write
	write = func(record dockerLine) error {
		if record.Time < since {
			return nil
		}
		return send(record)
	}
	if res.Header.Get("Content-Type") == "application/vnd.docker.raw-stream" {
		read := bufio.NewReaderSize(res.Body, 8192)
		var line boundedLine
		for {
			data, err := read.ReadSlice('\n')
			if line.ingest(data, "tty", write) != nil {
				return ""
			}
			if err != nil && err != bufio.ErrBufferFull {
				break
			}
		}
		if ctx.Err() == nil {
			_ = line.flush("tty", write)
		}
		return ""
	}
	var lines [2]boundedLine
	streams := [2]string{"stdout", "stderr"}
	var header [8]byte
	var data []byte
	for {
		if _, err := io.ReadFull(res.Body, header[:]); err != nil {
			break
		}
		size := int(binary.BigEndian.Uint32(header[4:]))
		if size > 1<<20 || header[0] < 1 || header[0] > 2 {
			return "ERROR"
		}
		if cap(data) < size {
			data = make([]byte, size)
		} else {
			data = data[:size]
		}
		if _, err := io.ReadFull(res.Body, data); err != nil {
			break
		}
		i := header[0] - 1
		part := data
		if len(lines[i].data) > 0 {
			prefix, _ := dockerTimestamp(part)
			part = part[prefix:]
		}
		if lines[i].ingest(part, streams[i], write) != nil {
			return ""
		}
	}
	if ctx.Err() == nil {
		for i := range lines {
			_ = lines[i].flush(streams[i], write)
		}
	}
	return ""
}

const journalFields = "MESSAGE,PRIORITY,_SYSTEMD_UNIT,_BOOT_ID,MESSAGE_ID,_TRANSPORT,CONTAINER_ID,CONTAINER_ID_FULL"

func journalArgs(g grant, extra ...string) []string {
	base := []string{"--system", "--no-pager", "--quiet", "--output=json", "--output-fields=" + journalFields}
	return append(append(base, extra...), "_SYSTEMD_UNIT="+g.Source.ContainerID, "_MACHINE_ID="+g.Source.Engine)
}

func attributedJournal(data []byte, target string) map[string]json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return nil
	}
	var actual string
	// Recheck the trusted field even though journalctl matched it: arrays
	// (duplicate fields) and journal manager 'UNIT=' hints are not attribution.
	if json.Unmarshal(fields["_SYSTEMD_UNIT"], &actual) != nil || actual != target {
		return nil
	}
	if string(fields["_TRANSPORT"]) == `"kernel"` || fields["CONTAINER_ID"] != nil || fields["CONTAINER_ID_FULL"] != nil {
		return nil
	}
	out := make(map[string]json.RawMessage, 7)
	for _, key := range []string{"MESSAGE", "PRIORITY", "_SYSTEMD_UNIT", "_BOOT_ID", "MESSAGE_ID", "__CURSOR", "__REALTIME_TIMESTAMP"} {
		if v := fields[key]; v != nil {
			out[key] = v
		}
	}
	return out
}

func followJournal(ctx context.Context, g grant, since int64, cursor string, open, gap func() error, write func(any) error) string {
	id, err := machineID()
	if err != nil || id != g.Source.Engine {
		return "MISSING"
	}
	probe, cancel := context.WithTimeout(ctx, 5*time.Second)
	err = command(probe, "/usr/bin/journalctl", "--system", "-n", "0", "--no-pager", "--quiet").Run()
	cancel()
	if err != nil {
		return "DENIED"
	}
	args := []string{"--follow", "--lines=200", fmt.Sprintf("--since=@%d.%06d", since/1e9, since%1e9/1e3)}
	if cursor != "-" {
		probe, cancel := context.WithTimeout(ctx, 5*time.Second)
		anchor, err := metadata(probe, "/usr/bin/journalctl", journalArgs(g, "--lines=1", "--cursor="+cursor)...)
		cancel()
		var actual string
		if err == nil && json.Unmarshal(attributedJournal(anchor, g.Source.ContainerID)["__CURSOR"], &actual) == nil && actual == cursor {
			args = append(args, "--after-cursor="+cursor)
		} else if gap() != nil {
			return ""
		}
	}
	cmd := command(ctx, "/usr/bin/journalctl", journalArgs(g, args...)...)
	stdout, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return "ERROR"
	}
	stop := func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }
	if err := open(); err != nil {
		stop()
		return ""
	}
	read := bufio.NewReaderSize(stdout, 64<<10)
	oversized := false
	for {
		data, err := read.ReadSlice('\n')
		if err == bufio.ErrBufferFull {
			oversized = true
			continue
		}
		if !oversized {
			fields := attributedJournal(data, g.Source.ContainerID)
			var ts string
			if json.Unmarshal(fields["__REALTIME_TIMESTAMP"], &ts) == nil {
				us, parseErr := strconv.ParseInt(ts, 10, 64)
				if parseErr == nil && us >= since/1e3 && write(fields) != nil {
					stop()
					return ""
				}
			}
		}
		oversized = false
		if err != nil {
			break
		}
	}
	if cmd.Wait() != nil && ctx.Err() == nil {
		return "ERROR"
	}
	return ""
}
