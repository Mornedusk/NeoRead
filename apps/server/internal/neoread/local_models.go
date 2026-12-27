package neoread

import (
	"context"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"neoread.local/server/internal/runtimeenv"
	"neoread.local/server/internal/vision"
)

func localModelHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = runtimeenv.Proxy
	return &http.Client{Transport: transport}
}

//go:embed local_models.json
var modelManifest []byte

type modelFile struct {
	File   string
	Bytes  int64
	SHA256 string
}
type modelSpec struct {
	Name, Repository, Revision string
	Files                      []modelFile
}
type modelMirror struct{ ID, URL string }

var catalog struct {
	Sources []modelMirror
	Models  map[string]modelSpec
}

func init() {
	if err := json.Unmarshal(modelManifest, &catalog); err != nil {
		panic(err)
	}
}

func mirror(name string) modelMirror {
	for _, m := range catalog.Sources {
		if m.ID == name {
			return m
		}
	}
	return modelMirror{}
}

func (m modelMirror) url(spec modelSpec, file modelFile) string {
	return strings.NewReplacer("{repo}", spec.Repository, "{revision}", spec.Revision, "{file}", file.File).Replace(m.URL)
}

type modelStatus struct {
	State           string `json:"state"`
	Origin          string `json:"origin"`
	Path            string `json:"path"`
	CustomPath      string `json:"customPath"`
	DownloadedBytes int64  `json:"downloadedBytes"`
	TotalBytes      int64  `json:"totalBytes"`
	Error           string `json:"error"`
}
type modelTransfer struct {
	cancel  context.CancelFunc
	bytes   atomic.Int64
	failure string
}
type modelDownloads struct {
	mu     sync.Mutex
	closed bool
	jobs   map[string]*modelTransfer
	wg     sync.WaitGroup
}

// Resolution does not depend on downloads or runtime invalidation.
type modelResolver struct {
	*serviceContext
	verifyMu sync.Mutex
	verified map[string]os.FileInfo
}

func (m *modelDownloads) close() {
	m.mu.Lock()
	m.closed = true
	for _, job := range m.jobs {
		if job.cancel != nil {
			job.cancel()
		}
	}
	m.mu.Unlock()
	m.wg.Wait()
}

func (s *modelResolver) modelSetting(key string) (string, error) {
	var v string
	if s.Store != nil {
		err := s.Store.DB.QueryRow("SELECT value FROM settings WHERE key=?", "models."+key).Scan(&v)
		if err != nil && err != sql.ErrNoRows {
			return "", errors.New("无法读取本地模型设置")
		}
	}
	if key == "source" && v == "" {
		v = catalog.Sources[0].ID
	}
	return v, nil
}

// Cache only successful checks for unchanged file identities. Polling must
// never read gigabytes of weights per tick.
func (m *modelResolver) verify(path string, file modelFile) error {
	m.verifyMu.Lock()
	defer m.verifyMu.Unlock()
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("无法打开 %s，请检查路径和读取权限", file.File)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != file.Bytes {
		return fmt.Errorf("%s 大小不符，应为 %d 字节", file.File, file.Bytes)
	}
	if m.verified == nil {
		m.verified = make(map[string]os.FileInfo)
	}
	if prev := m.verified[file.SHA256]; prev != nil && prev.ModTime() == info.ModTime() && os.SameFile(prev, info) {
		return nil
	}
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil || hex.EncodeToString(h.Sum(nil)) != file.SHA256 {
		return fmt.Errorf("%s 的 SHA-256 校验失败", file.File)
	}
	m.verified[file.SHA256] = info
	return nil
}

func (m *modelResolver) validate(spec modelSpec, path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil || path == "" {
		return "", errors.New("模型路径无效")
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", errors.New("模型路径不存在或无法访问")
	}
	if len(spec.Files) == 1 {
		file := spec.Files[0]
		if !info.IsDir() {
			if !strings.EqualFold(filepath.Ext(abs), filepath.Ext(file.File)) {
				return "", errors.New("请选择 ONNX 文件或所在目录")
			}
			return abs, m.verify(abs, file)
		}
		candidates := []string{filepath.Join(abs, file.File)}
		entries, err := os.ReadDir(abs)
		if err != nil {
			return "", errors.New("无法读取模型目录")
		}
		for _, e := range entries {
			if ok, _ := filepath.Match(spec.Name+"-*.onnx", e.Name()); ok {
				candidates = append(candidates, filepath.Join(abs, e.Name()))
			}
		}
		for _, p := range candidates {
			if err = m.verify(p, file); err == nil {
				return p, nil
			}
		}
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("请选择包含模型和视觉投影的目录")
	}
	for _, file := range spec.Files {
		if err = m.verify(filepath.Join(abs, file.File), file); err != nil {
			return "", err
		}
	}
	return abs, nil
}

func (s *modelResolver) modelDir(key string) string {
	if s.Store == nil {
		return ""
	}
	return filepath.Join(s.Store.Root, "models", key, catalog.Models[key].Revision)
}

func (s *modelResolver) resolveLocalModel(key string) modelStatus {
	spec := catalog.Models[key]
	status := modelStatus{State: "missing", Origin: "missing"}
	for _, f := range spec.Files {
		status.TotalBytes += f.Bytes
	}
	custom, err := s.modelSetting(key)
	if err != nil {
		status.State, status.Error = "failed", err.Error()
		return status
	}
	status.CustomPath = custom
	var env, bundle, runtimeDir string
	worker := os.Getenv("NEOREAD_PROCESSOR")
	if key == "layout" {
		env = os.Getenv("NEOREAD_LAYOUT_MODEL")
		if worker != "" {
			bundle = filepath.Join(filepath.Dir(worker), "models", spec.Name+"-"+spec.Revision+".onnx")
		}
	} else {
		env = os.Getenv("NEOREAD_PADDLE_VL_MODELS")
		runtimeDir = os.Getenv("NEOREAD_PADDLE_VL")
		if worker != "" {
			bundle = filepath.Join(filepath.Dir(worker), "..", "paddle-vl")
		}
		if strings.EqualFold(filepath.Clean(runtimeDir), filepath.Clean(bundle)) {
			runtimeDir = ""
		}
	}
	for _, candidate := range []struct{ origin, path string }{{"custom", custom}, {"env", env}, {"env", runtimeDir}, {"downloaded", s.modelDir(key)}, {"bundled", bundle}} {
		if candidate.path == "" {
			continue
		}
		path, err := s.validate(spec, candidate.path)
		if err != nil {
			if candidate.origin == "custom" || candidate.path == env {
				status.State, status.Error = "failed", err.Error()
				break
			}
			continue
		}
		status.State, status.Origin, status.Path = "ready", candidate.origin, path
		status.DownloadedBytes = status.TotalBytes
		break
	}
	return status
}

func (s *modelService) localModelStatus(key string) modelStatus {
	status := s.resolveLocalModel(key)
	s.downloads.mu.Lock()
	defer s.downloads.mu.Unlock()
	if job := s.downloads.jobs[key]; job != nil {
		status.DownloadedBytes = job.bytes.Load()
		status.Error = job.failure
		status.State = "downloading"
		if job.failure != "" {
			status.State = "failed"
		}
	}
	return status
}

func (s *modelService) getLocalModels(w http.ResponseWriter, r *http.Request) {
	source, err := s.modelSetting("source")
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	var sources []string
	for _, m := range catalog.Sources {
		sources = append(sources, m.ID)
	}
	respond(w, 200, map[string]any{"source": source, "sources": sources, "layout": s.localModelStatus("layout"), "vision": s.localModelStatus("vision")})
}

func (s *modelService) updateLocalModels(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source     string  `json:"source"`
		ID         string  `json:"id"`
		CustomPath *string `json:"customPath"`
	}
	if !decode(w, r, &req) {
		return
	}
	key, value := "source", req.Source
	if spec, ok := catalog.Models[req.ID]; ok && req.CustomPath != nil && req.Source == "" {
		key, value = req.ID, strings.TrimSpace(*req.CustomPath)
		if value != "" {
			path, err := s.validate(spec, value)
			if err != nil {
				fail(w, 400, err.Error())
				return
			}
			value = path
		}
	} else if req.ID != "" || req.CustomPath != nil || mirror(value).ID == "" {
		fail(w, 400, "请选择有效的模型和路径或下载源")
		return
	}
	if _, err := s.Store.DB.Exec("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", "models."+key, value); err != nil {
		fail(w, 500, "无法保存本地模型设置")
		return
	}
	if key != "source" {
		s.downloads.mu.Lock()
		if job := s.downloads.jobs[key]; job != nil && job.failure != "" {
			delete(s.downloads.jobs, key)
		}
		s.downloads.mu.Unlock()
		s.refreshModel(key)
	}
	s.getLocalModels(w, r)
}

func (s *modelService) refreshModel(key string) {
	s.weightsChanged(key, s.resolveLocalModel(key).Path)
}

func (s *processingService) refreshWeights(key, path string) {
	if key == "layout" {
		w := &s.layoutWorkers
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.idle != nil && w.idle.config.model != path {
			w.timer.Stop()
			w.idle.stop()
			w.idle = nil
		}
	} else if s.vision != nil {
		s.vision.RefreshWeights(path)
	}
}

func (s *modelResolver) visionWeights() (vision.Weights, error) {
	model := s.resolveLocalModel("vision")
	if model.Error != "" {
		return vision.Weights{}, errors.New(model.Error)
	}
	files := catalog.Models["vision"].Files
	return vision.Weights{Directory: model.Path, Model: files[0].File, Projection: files[1].File}, nil
}

func (s *modelService) downloadLocalModel(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("id")
	spec, ok := catalog.Models[key]
	if !ok {
		fail(w, 404, "未知模型")
		return
	}
	source, err := s.modelSetting("source")
	if err != nil || mirror(source).ID == "" {
		fail(w, 500, "无法读取下载源")
		return
	}
	m := &s.downloads
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		fail(w, 503, "服务正在关闭")
		return
	}
	job := m.jobs[key]
	if r.Method == http.MethodDelete {
		if job != nil && job.cancel != nil {
			job.cancel()
		}
	} else if job == nil || job.cancel == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
		job = &modelTransfer{cancel: cancel}
		if m.jobs == nil {
			m.jobs = make(map[string]*modelTransfer)
		}
		m.jobs[key] = job
		m.wg.Add(1)
		go func(task string) {
			defer m.wg.Done()
			defer cancel()
			s.diagnosticEvent(slog.LevelInfo, "models.download_start", "taskId", task, "model", key, "source", source)
			err := job.install(ctx, localModelHTTPClient(), s.modelDir(key), spec, mirror(source))
			outcome := "complete"
			level := slog.LevelInfo
			m.mu.Lock()
			job.cancel = nil
			if err != nil && ctx.Err() != context.Canceled {
				job.failure = err.Error()
				if ctx.Err() == context.DeadlineExceeded {
					job.failure = "模型下载超时"
				}
				outcome, level = "failed", slog.LevelError
			} else {
				delete(m.jobs, key)
				if err != nil {
					outcome = "canceled"
				}
			}
			m.mu.Unlock()
			if err == nil {
				if s.Store != nil {
					_, _ = s.Store.DB.Exec("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", "models."+key, "")
				}
				s.refreshModel(key)
			}
			s.diagnosticEvent(level, "models.download_finish", "taskId", task, "model", key, "source", source, "status", outcome, "bytes", job.bytes.Load())
		}(requestID(r.Context()))
	}
	m.mu.Unlock()
	s.getLocalModels(w, r)
}

func (job *modelTransfer) install(ctx context.Context, client *http.Client, dir string, spec modelSpec, source modelMirror) error {
	if os.MkdirAll(dir, 0700) != nil {
		return errors.New("无法创建模型缓存目录")
	}
	for _, f := range spec.Files {
		path := filepath.Join(dir, f.File)
		part := path + ".part"
		if err := os.Remove(part); err != nil && !os.IsNotExist(err) {
			return errors.New("无法清理上次下载的临时文件")
		}
		defer os.Remove(part)
		if err := job.fetch(ctx, client, part, source.url(spec, f), f); err != nil {
			return err
		}
	}
	// Do not publish the first half of a vision model on cancellation or
	// a failed projector check. Each destination is revision-pinned.
	if err := ctx.Err(); err != nil {
		return err
	}
	for _, f := range spec.Files {
		path := filepath.Join(dir, f.File)
		if os.Rename(path+".part", path) != nil {
			return errors.New("无法保存模型，请检查目录权限")
		}
	}
	return nil
}

func (job *modelTransfer) Write(p []byte) (int, error) {
	job.bytes.Add(int64(len(p)))
	return len(p), nil
}

func (job *modelTransfer) fetch(ctx context.Context, client *http.Client, part, url string, file modelFile) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return errors.New("下载地址无效")
	}
	res, err := client.Do(req)
	if err != nil {
		return errors.New("模型下载失败，请检查网络或切换下载源")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("模型下载失败，HTTP %d", res.StatusCode)
	}
	if res.ContentLength >= 0 && res.ContentLength != file.Bytes {
		return errors.New("模型下载大小不符")
	}
	out, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("无法创建临时文件")
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h, job), io.LimitReader(res.Body, file.Bytes+1))
	closeErr := out.Close()
	if err != nil || closeErr != nil {
		return errors.New("下载中断，请检查网络与磁盘空间")
	}
	if n != file.Bytes || hex.EncodeToString(h.Sum(nil)) != file.SHA256 {
		return fmt.Errorf("%s 大小或 SHA-256 校验失败", file.File)
	}
	return nil
}
