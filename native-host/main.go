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
	"sync/atomic"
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
	Type        string `json:"type"`
	ID          string `json:"id"`
	URL         string `json:"url"`
	Filename    string `json:"filename"`
	Cookies     string `json:"cookies"`
	Referrer    string `json:"referrer"`
	Path        string `json:"path"`
	Connections int    `json:"connections"`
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
			id             TEXT PRIMARY KEY,
			url            TEXT NOT NULL,
			filename       TEXT NOT NULL,
			save_path      TEXT DEFAULT '',
			bytes_received INTEGER DEFAULT 0,
			total_bytes    INTEGER DEFAULT 0,
			state          TEXT DEFAULT 'downloading',
			error          TEXT DEFAULT '',
			start_time     TEXT,
			end_time       TEXT DEFAULT ''
		)`)
	if err != nil {
		return nil, err
	}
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
		exec.Command("open", "-R", msg.Path).Run()
	}
}

// ── Download Dispatch ─────────────────────────────────────────────────────────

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

		conns := msg.Connections
		if conns < 1 {
			conns = 1
		}

		err := h.fetch(ctx, msg.ID, msg.URL, msg.Filename, msg.Cookies, msg.Referrer, conns)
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

// fetch checks server capabilities then dispatches to parallel or single.
func (h *Host) fetch(ctx context.Context, id, url, filename, cookies, referrer string, connections int) error {
	const minParallelSize = 5 * 1024 * 1024 // only parallelize files > 5 MB

	log.Printf("[%s] START filename=%q connections=%d url=%s", id[:8], filename, connections, url)

	if connections > 1 {
		t0 := time.Now()
		head, err := http.NewRequestWithContext(ctx, "HEAD", url, nil)
		if err == nil {
			setHeaders(head, cookies, referrer)
			resp, err := http.DefaultClient.Do(head)
			if err != nil {
				log.Printf("[%s] HEAD failed (%v) → falling back to single", id[:8], err)
			} else {
				resp.Body.Close()
				acceptRanges := resp.Header.Get("Accept-Ranges")
				contentLen := resp.ContentLength
				log.Printf("[%s] HEAD done in %v  Accept-Ranges=%q  Content-Length=%d (%s)",
					id[:8], time.Since(t0).Round(time.Millisecond),
					acceptRanges, contentLen, formatLogBytes(contentLen))
				if acceptRanges == "bytes" && contentLen >= minParallelSize {
					log.Printf("[%s] → parallel mode (%d connections)", id[:8], connections)
					return h.fetchParallel(ctx, id, url, filename, cookies, referrer, contentLen, connections)
				}
				if acceptRanges != "bytes" {
					log.Printf("[%s] → single mode (server does not support Accept-Ranges)", id[:8])
				} else {
					log.Printf("[%s] → single mode (file too small for parallel: %s < 5 MB)", id[:8], formatLogBytes(contentLen))
				}
			}
		}
	}
	log.Printf("[%s] → single mode", id[:8])
	return h.fetchSingle(ctx, id, url, filename, cookies, referrer)
}

// ── Single-connection download ────────────────────────────────────────────────

func (h *Host) fetchSingle(ctx context.Context, id, url, filename, cookies, referrer string) error {
	t0 := time.Now()
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return err
	}
	setHeaders(req, cookies, referrer)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	log.Printf("[%s] GET response in %v  status=%d  Content-Length=%d  Encoding=%q",
		id[:8], time.Since(t0).Round(time.Millisecond),
		resp.StatusCode, resp.ContentLength, resp.Header.Get("Content-Encoding"))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			return fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, msg)
	}

	totalBytes := resp.ContentLength
	h.db.Exec(`UPDATE downloads SET total_bytes=? WHERE id=?`, totalBytes, id)

	savePath := uniquePath(filepath.Join(saveDir(), filename))
	f, err := os.Create(savePath)
	if err != nil {
		return err
	}
	defer f.Close()

	h.db.Exec(`UPDATE downloads SET save_path=? WHERE id=?`, savePath, id)

	buf := make([]byte, 256*1024) // 256 KB buffer
	var bytesReceived, lastCheck int64
	lastTime := time.Now()

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := f.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
			bytesReceived += int64(n)

			if elapsed := time.Since(lastTime).Seconds(); elapsed >= 0.2 {
				speed := float64(bytesReceived-lastCheck) / elapsed
				lastCheck = bytesReceived
				lastTime = time.Now()
				log.Printf("[%s] single  received=%s  speed=%s/s",
					id[:8], formatLogBytes(bytesReceived), formatLogBytes(int64(speed)))
				h.db.Exec(`UPDATE downloads SET bytes_received=? WHERE id=?`, bytesReceived, id)
				h.writeMsg(OutMessage{
					Type: "PROGRESS", ID: id,
					BytesReceived: bytesReceived, TotalBytes: totalBytes, Speed: speed,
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

	elapsed := time.Since(t0)
	avgSpeed := float64(bytesReceived) / elapsed.Seconds()
	log.Printf("[%s] single DONE  total=%s  time=%v  avg=%s/s",
		id[:8], formatLogBytes(bytesReceived), elapsed.Round(time.Millisecond), formatLogBytes(int64(avgSpeed)))

	h.db.Exec(`UPDATE downloads SET state='complete', bytes_received=?, save_path=?, end_time=? WHERE id=?`,
		bytesReceived, savePath, now(), id)
	h.writeMsg(OutMessage{Type: "COMPLETE", ID: id, Filename: filename, SavePath: savePath})
	return nil
}

// ── Parallel segment download ─────────────────────────────────────────────────

func (h *Host) fetchParallel(ctx context.Context, id, url, filename, cookies, referrer string, totalBytes int64, connections int) error {
	t0 := time.Now()
	savePath := uniquePath(filepath.Join(saveDir(), filename))
	f, err := os.Create(savePath)
	if err != nil {
		return err
	}
	defer f.Close()

	// Pre-allocate the full file size so WriteAt works concurrently
	if err := f.Truncate(totalBytes); err != nil {
		return err
	}

	h.db.Exec(`UPDATE downloads SET total_bytes=?, save_path=? WHERE id=?`, totalBytes, savePath, id)

	segSize := totalBytes / int64(connections)
	var (
		wg           sync.WaitGroup
		firstErr     error
		errMu        sync.Mutex
		totalWritten int64 // atomic
		lastReported int64
		lastTime     = time.Now()
	)

	for i := 0; i < connections; i++ {
		start := int64(i) * segSize
		end := start + segSize - 1
		if i == connections-1 {
			end = totalBytes - 1 // last segment gets the remainder
		}
		log.Printf("[%s] segment %d/%d  bytes=%d-%d (%s)", id[:8], i+1, connections, start, end, formatLogBytes(end-start+1))

		wg.Add(1)
		go func(seg int, start, end int64) {
			defer wg.Done()
			t := time.Now()

			req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
			if err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
				return
			}
			setHeaders(req, cookies, referrer)
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
				return
			}
			defer resp.Body.Close()

			buf := make([]byte, 256*1024) // 256 KB per segment
			offset := start
			for {
				n, readErr := resp.Body.Read(buf)
				if n > 0 {
					if _, writeErr := f.WriteAt(buf[:n], offset); writeErr != nil {
						errMu.Lock()
						if firstErr == nil {
							firstErr = writeErr
						}
						errMu.Unlock()
						return
					}
					offset += int64(n)
					written := atomic.AddInt64(&totalWritten, int64(n))

					// Report progress from whichever goroutine crosses the 0.5s mark
					now := time.Now()
					errMu.Lock()
					if elapsed := now.Sub(lastTime).Seconds(); elapsed >= 0.2 {
						speed := float64(written-lastReported) / elapsed
						lastReported = written
						lastTime = now
						errMu.Unlock()
						h.db.Exec(`UPDATE downloads SET bytes_received=? WHERE id=?`, written, id)
						h.writeMsg(OutMessage{
							Type: "PROGRESS", ID: id,
							BytesReceived: written, TotalBytes: totalBytes, Speed: speed,
						})
					} else {
						errMu.Unlock()
					}
				}
				if readErr == io.EOF {
					break
				}
				if readErr != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = readErr
					}
					errMu.Unlock()
					return
				}
				if ctx.Err() != nil {
					return
				}
			}
			segBytes := offset - start
			segSpeed := float64(segBytes) / time.Since(t).Seconds()
			log.Printf("[%s] segment %d done  bytes=%s  time=%v  speed=%s/s",
				id[:8], seg, formatLogBytes(segBytes), time.Since(t).Round(time.Millisecond), formatLogBytes(int64(segSpeed)))
		}(i+1, start, end)
	}

	wg.Wait()

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if firstErr != nil {
		return firstErr
	}

	elapsed := time.Since(t0)
	avgSpeed := float64(totalBytes) / elapsed.Seconds()
	log.Printf("[%s] parallel DONE  total=%s  time=%v  avg=%s/s",
		id[:8], formatLogBytes(totalBytes), elapsed.Round(time.Millisecond), formatLogBytes(int64(avgSpeed)))

	h.db.Exec(`UPDATE downloads SET state='complete', bytes_received=?, save_path=?, end_time=? WHERE id=?`,
		totalBytes, savePath, now(), id)
	h.writeMsg(OutMessage{Type: "COMPLETE", ID: id, Filename: filename, SavePath: savePath})
	return nil
}

// ── Helpers ───────────────────────────────────────────────────────────────────

func setHeaders(req *http.Request, cookies, referrer string) {
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	req.Header.Set("Accept-Encoding", "identity")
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
}

func formatLogBytes(b int64) string {
	if b < 0 {
		return "?"
	}
	switch {
	case b >= 1<<30:
		return fmt.Sprintf("%.2f GB", float64(b)/(1<<30))
	case b >= 1<<20:
		return fmt.Sprintf("%.2f MB", float64(b)/(1<<20))
	case b >= 1<<10:
		return fmt.Sprintf("%.2f KB", float64(b)/(1<<10))
	default:
		return fmt.Sprintf("%d B", b)
	}
}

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

func initLogger() {
	logFile, err := os.OpenFile(filepath.Join(dataDir(), "debug.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		log.SetOutput(os.Stderr)
		return
	}
	log.SetOutput(logFile)
	log.SetFlags(log.Ltime | log.Lmicroseconds)
}

func main() {
	initLogger()

	host, err := NewHost()
	if err != nil {
		log.Fatal("Failed to init:", err)
	}
	host.Run()
}
