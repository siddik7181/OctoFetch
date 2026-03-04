package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	
	_ "modernc.org/sqlite"
)

// ── Paths ─────────────────────────────────────────────────────────────────────

func dataDir() string {
	home, _ := os.UserHomeDir()
	dir := filepath.Join(home, ".octofetch")
	os.MkdirAll(dir, 0o755)
	return dir
}

func saveDir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Downloads")
}

// ── Message types ─────────────────────────────────────────────────────────────

type InMessage struct {
	Type     string `json:"type"`
	ID       string `json:"id"`
	URL      string `json:"url"`
	Filename string `json:"filename"`
	Cookies  string `json:"cookies"`
	Referrer string `json:"referrer"`
	Path     string `json:"path"`
}

type OutMessage struct {
	Type          string           `json:"type"`
	ID            string           `json:"id,omitempty"`
	BytesReceived int64            `json:"bytesReceived,omitempty"`
	TotalBytes    int64            `json:"totalBytes,omitempty"`
	Speed         float64          `json:"speed,omitempty"`
	Filename      string           `json:"filename,omitempty"`
	SavePath      string           `json:"savePath,omitempty"`
	Error         string           `json:"error,omitempty"`
	Active        []DownloadRecord `json:"active,omitempty"`
	History       []DownloadRecord `json:"history,omitempty"`
}

type DownloadRecord struct {
	ID            string  `json:"id"`
	URL           string  `json:"url"`
	Filename      string  `json:"filename"`
	SavePath      string  `json:"savePath,omitempty"`
	BytesReceived int64   `json:"bytesReceived"`
	TotalBytes    int64   `json:"totalBytes"`
	Speed         float64 `json:"speed,omitempty"`
	State         string  `json:"state"`
	Error         string  `json:"error,omitempty"`
	StartTime     string  `json:"startTime"`
	EndTime       string  `json:"endTime,omitempty"`
}

// ── Host ──────────────────────────────────────────────────────────────────────

type Host struct {
	db      *sql.DB
	active  map[string]context.CancelFunc
	mu      sync.Mutex
	writeMu sync.Mutex
}

func NewHost() (*Host, error) {
	db, err := sql.Open("sqlite", filepath.Join(dataDir(), "downloads.db"))
	if err != nil {
		return nil, err
	}
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS downloads (
			id            TEXT PRIMARY KEY,
			url           TEXT NOT NULL,
			filename      TEXT NOT NULL,
			save_path     TEXT DEFAULT '',
			bytes_received INTEGER DEFAULT 0,
			total_bytes   INTEGER DEFAULT 0,
			state         TEXT DEFAULT 'downloading',
			error         TEXT DEFAULT '',
			start_time    TEXT,
			end_time      TEXT DEFAULT ''
		)`)
	if err != nil {
		return nil, err
	}
	// Mark any lingering in-progress rows as interrupted (host was killed mid-download)
	db.Exec(`UPDATE downloads SET state='error', error='Interrupted', end_time=?
	         WHERE state='downloading'`, now())
	return &Host{db: db, active: make(map[string]context.CancelFunc)}, nil
}

func now() string { return time.Now().UTC().Format(time.RFC3339) }

// ── Native Messaging I/O ──────────────────────────────────────────────────────

func (h *Host) readMsg() (InMessage, error) {
	var length uint32
	if err := binary.Read(os.Stdin, binary.LittleEndian, &length); err != nil {
		return InMessage{}, err
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(os.Stdin, buf); err != nil {
		return InMessage{}, err
	}
	var msg InMessage
	return msg, json.Unmarshal(buf, &msg)
}

func (h *Host) writeMsg(msg OutMessage) {
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	binary.Write(os.Stdout, binary.LittleEndian, uint32(len(data)))
	os.Stdout.Write(data)
}

// ── Main Loop ─────────────────────────────────────────────────────────────────

func (h *Host) Run() {
	for {
		msg, err := h.readMsg()
		if err != nil {
			return // EOF = extension disconnected
		}
		go h.handle(msg)
	}
}

func (h *Host) handle(msg InMessage) {
	switch msg.Type {
	case "START_DOWNLOAD":
		h.startDownload(msg)
	case "CANCEL_DOWNLOAD":
		h.cancelDownload(msg.ID)
	case "GET_DOWNLOADS":
		h.sendDownloadsList()
	case "CLEAR_HISTORY":
		h.db.Exec(`DELETE FROM downloads WHERE state != 'downloading'`)
	case "SHOW_IN_FINDER":
		// -R selects the file in Finder without opening it
		exec.Command("open", "-R", msg.Path).Run()
	}
}

// ── Download Engine ───────────────────────────────────────────────────────────

func (h *Host) startDownload(msg InMessage) {
	h.db.Exec(
		`INSERT OR REPLACE INTO downloads (id, url, filename, state, start_time) VALUES (?, ?, ?, 'downloading', ?)`,
		msg.ID, msg.URL, msg.Filename, now(),
	)

	ctx, cancel := context.WithCancel(context.Background())
	h.mu.Lock()
	h.active[msg.ID] = cancel
	h.mu.Unlock()

	go func() {
		defer func() {
			h.mu.Lock()
			delete(h.active, msg.ID)
			h.mu.Unlock()
		}()

		err := h.fetch(ctx, msg.ID, msg.URL, msg.Filename, msg.Cookies, msg.Referrer)
		if err == nil {
			return
		}
		if ctx.Err() != nil {
			h.db.Exec(`UPDATE downloads SET state='cancelled', end_time=? WHERE id=?`, now(), msg.ID)
			h.writeMsg(OutMessage{Type: "CANCELLED", ID: msg.ID})
		} else {
			h.db.Exec(`UPDATE downloads SET state='error', error=?, end_time=? WHERE id=?`, err.Error(), now(), msg.ID)
			h.writeMsg(OutMessage{Type: "ERROR", ID: msg.ID, Error: err.Error()})
		}
	}()
}

func (h *Host) fetch(ctx context.Context, id, url, filename, cookies, referrer string) error {
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return err
	}
	// Mimic a real browser request to satisfy CDN/server validation
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	req.Header.Set("Accept-Encoding", "identity") // avoid compressed responses we'd have to decompress manually
	req.Header.Set("Sec-Fetch-Dest", "document")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Sec-Fetch-Site", "none")
	req.Header.Set("Sec-Fetch-User", "?1")
	req.Header.Set("Upgrade-Insecure-Requests", "1")
	if cookies != "" {
		req.Header.Set("Cookie", cookies)
	}
	if referrer != "" {
		req.Header.Set("Referer", referrer)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Read up to 512 bytes of the error body to surface the server's reason
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			return fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, msg)
	}

	totalBytes := resp.ContentLength // -1 if server doesn't send Content-Length
	h.db.Exec(`UPDATE downloads SET total_bytes=? WHERE id=?`, totalBytes, id)

	// Deduplicate filename if it already exists
	savePath := uniquePath(filepath.Join(saveDir(), filename))
	f, err := os.Create(savePath)
	if err != nil {
		return err
	}
	defer f.Close()

	h.db.Exec(`UPDATE downloads SET save_path=? WHERE id=?`, savePath, id)

	buf := make([]byte, 32*1024)
	var bytesReceived, lastCheck int64
	lastTime := time.Now()

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := f.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
			bytesReceived += int64(n)

			if elapsed := time.Since(lastTime).Seconds(); elapsed >= 0.5 {
				speed := float64(bytesReceived-lastCheck) / elapsed
				lastCheck = bytesReceived
				lastTime = time.Now()
				h.db.Exec(`UPDATE downloads SET bytes_received=? WHERE id=?`, bytesReceived, id)
				h.writeMsg(OutMessage{
					Type:          "PROGRESS",
					ID:            id,
					BytesReceived: bytesReceived,
					TotalBytes:    totalBytes,
					Speed:         speed,
				})
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}

	h.db.Exec(`UPDATE downloads SET state='complete', bytes_received=?, save_path=?, end_time=? WHERE id=?`,
		bytesReceived, savePath, now(), id)
	h.writeMsg(OutMessage{Type: "COMPLETE", ID: id, Filename: filename, SavePath: savePath})
	return nil
}

func (h *Host) cancelDownload(id string) {
	h.mu.Lock()
	cancel, ok := h.active[id]
	h.mu.Unlock()
	if ok {
		cancel()
	}
}

func (h *Host) sendDownloadsList() {
	rows, err := h.db.Query(`
		SELECT id, url, filename, save_path, bytes_received, total_bytes, state, error, start_time, end_time
		FROM downloads ORDER BY start_time DESC LIMIT 200`)
	if err != nil {
		return
	}
	defer rows.Close()

	h.mu.Lock()
	activeIDs := make(map[string]bool, len(h.active))
	for id := range h.active {
		activeIDs[id] = true
	}
	h.mu.Unlock()

	var activeList, historyList []DownloadRecord
	for rows.Next() {
		var r DownloadRecord
		rows.Scan(&r.ID, &r.URL, &r.Filename, &r.SavePath,
			&r.BytesReceived, &r.TotalBytes, &r.State, &r.Error, &r.StartTime, &r.EndTime)
		if activeIDs[r.ID] {
			activeList = append(activeList, r)
		} else {
			historyList = append(historyList, r)
		}
	}

	h.writeMsg(OutMessage{Type: "DOWNLOADS_LIST", Active: activeList, History: historyList})
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// uniquePath returns a non-conflicting file path by appending (1), (2), etc.
func uniquePath(path string) string {
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return path
	}
	ext := filepath.Ext(path)
	base := path[:len(path)-len(ext)]
	for i := 1; i < 1000; i++ {
		candidate := fmt.Sprintf("%s (%d)%s", base, i, ext)
		if _, err := os.Stat(candidate); os.IsNotExist(err) {
			return candidate
		}
	}
	return path
}

func main() {
	// Silence log output — stdout is reserved for native messaging protocol
	log.SetOutput(os.Stderr)

	host, err := NewHost()
	if err != nil {
		log.Fatal("Failed to init:", err)
	}
	host.Run()
}
