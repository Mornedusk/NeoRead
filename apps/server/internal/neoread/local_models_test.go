package neoread

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLocalModelCatalog(t *testing.T) {
	layout, vision := catalog.Models["layout"], catalog.Models["vision"]
	if len(catalog.Sources) != 3 || layout.Files[0].Bytes != 136832715 || vision.Files[0].Bytes != 935768736 || vision.Files[1].Bytes != 881770560 {
		t.Fatal(catalog)
	}
	for _, spec := range catalog.Models {
		for _, file := range spec.Files {
			for name, want := range map[string]string{
				"modelscope":  "https://modelscope.cn/api/v1/models/" + spec.Repository + "/repo?Revision=master&FilePath=" + file.File,
				"huggingface": "https://huggingface.co/" + spec.Repository + "/resolve/" + spec.Revision + "/" + file.File,
				"hf-mirror":   "https://hf-mirror.com/" + spec.Repository + "/resolve/" + spec.Revision + "/" + file.File,
			} {
				if got := mirror(name).url(spec, file); got != want {
					t.Fatal(got)
				}
			}
		}
	}
}

func tinyModel(t *testing.T, key string) modelSpec {
	t.Helper()
	original := catalog.Models[key]
	spec := original
	spec.Files = append([]modelFile(nil), spec.Files...)
	for i := range spec.Files {
		spec.Files[i].Bytes = 4
		spec.Files[i].SHA256 = fmt.Sprintf("%x", sha256.Sum256([]byte("test")))
	}
	catalog.Models[key] = spec
	t.Cleanup(func() { catalog.Models[key] = original })
	return spec
}

func TestLocalModelOfflineSettings(t *testing.T) {
	s := testServer(t)
	tinyModel(t, "layout")
	dir := t.TempDir()
	path := filepath.Join(dir, "PP-DocLayoutV4-local.onnx")
	put := func(v any, code int) {
		w := request(t, s, "PUT", "/api/local-models", strings.NewReader(jsonText(v)))
		if w.Code != code {
			t.Fatal(w.Code, w.Body)
		}
	}
	custom := map[string]string{"id": "layout", "customPath": dir}
	put(custom, 400)
	for _, data := range []string{"bad", "fake", "test"} {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if data != "test" {
			put(custom, 400)
		}
	}
	put(custom, 200)
	put(map[string]string{"source": "hf-mirror"}, 200)
	t.Setenv("NEOREAD_LAYOUT_MODEL", path)
	reopened := NewServer(s.Store, "test-secret", "")
	defer reopened.Close()
	if status := reopened.model.localModelStatus("layout"); status.Path != path || status.Origin != "custom" {
		t.Fatal(status)
	}
	if source, _ := reopened.model.modelSetting("source"); source != "hf-mirror" {
		t.Fatal(source)
	}
	custom["customPath"] = ""
	put(custom, 200)
	if s.model.localModelStatus("layout").Origin != "env" {
		t.Fatal("override not restored")
	}
	vision := tinyModel(t, "vision")
	custom["id"], custom["customPath"] = "vision", dir
	for _, f := range vision.Files {
		put(custom, 400)
		if err := os.WriteFile(filepath.Join(dir, f.File), []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put(custom, 200)
	weights, err := s.model.visionWeights()
	if err != nil || weights.Directory != dir || weights.Model != vision.Files[0].File || weights.Projection != vision.Files[1].File {
		t.Fatal(weights, err)
	}
}

func TestLocalModelDownload(t *testing.T) {
	spec := tinyModel(t, "layout")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/ok", 308)
			return
		}
		if r.URL.Path == "/slow" {
			<-r.Context().Done()
			return
		}
		if r.URL.Path == "/ok" {
			fmt.Fprint(w, "test")
		} else {
			fmt.Fprint(w, "fake")
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	for _, path := range []string{"/redirect", "/bad", "/slow"} {
		job := new(modelTransfer)
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		err := job.install(ctx, server.Client(), dir, spec, modelMirror{URL: server.URL + path})
		cancel()
		if (err == nil) != (path == "/redirect") {
			t.Fatal(path, err)
		}
		data, _ := os.ReadFile(filepath.Join(dir, spec.Files[0].File))
		entries, _ := os.ReadDir(dir)
		if string(data) != "test" || len(entries) != 1 {
			t.Fatal("invalid publication", entries)
		}
	}
}

func TestLocalModelDownloadLifecycle(t *testing.T) {
	for _, action := range []string{"cancel", "close"} {
		t.Run(action, func(t *testing.T) {
			s := testServer(t)
			tinyModel(t, "vision")
			started := make(chan struct{}, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !strings.Contains(r.URL.Path, "mmproj") {
					fmt.Fprint(w, "test")
					return
				}
				w.WriteHeader(200)
				w.(http.Flusher).Flush()
				started <- struct{}{}
				<-r.Context().Done()
			}))
			defer server.Close()
			defer s.Close()
			old := catalog.Sources[0]
			catalog.Sources[0].URL = server.URL + "/{file}"
			t.Cleanup(func() { catalog.Sources[0] = old })
			const path = "/api/local-models/vision/download"
			if w := request(t, s, "POST", path, nil); w.Code != 200 {
				t.Fatal(w.Body)
			}
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("download not started")
			}
			if st := s.model.localModelStatus("vision"); st.State != "downloading" || st.DownloadedBytes != 4 {
				t.Fatal(st)
			}
			if action == "cancel" {
				if w := request(t, s, "DELETE", path, nil); w.Code != 200 {
					t.Fatal(w.Body)
				}
				s.model.downloads.wg.Wait()
			} else {
				s.Close()
			}
			entries, err := os.ReadDir(s.model.modelDir("vision"))
			if err != nil || len(entries) != 0 {
				t.Fatal(entries, err)
			}
		})
	}
}

func TestLocalModelWorkerSwitch(t *testing.T) {
	s := testServer(t)
	setLayoutChild(t, "resident")
	spec := tinyModel(t, "layout")
	write := func(dir string) string {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dir, spec.Files[0].File)
		if err := os.WriteFile(p, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	t.Setenv("NEOREAD_LAYOUT_MODEL", "")
	cache := write(s.model.modelDir("layout"))
	run := func(path string) {
		if err := s.processing.runLayout(t.Context(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err != nil {
			t.Fatal(err)
		}
		if s.processing.layoutWorkers.idle.config.model != path {
			t.Fatal("worker model", s.processing.layoutWorkers.idle.config)
		}
	}
	run(cache)
	prev := s.processing.layoutWorkers.idle
	custom := write(t.TempDir())
	w := request(t, s, "PUT", "/api/local-models", strings.NewReader(jsonText(map[string]string{"id": "layout", "customPath": custom})))
	if w.Code != 200 || s.processing.layoutWorkers.idle != nil {
		t.Fatal(w.Body)
	}
	select {
	case <-prev.done:
	default:
		t.Fatal("stale worker")
	}
	run(custom)
}

func TestLocalModelDownloadClearsBrokenCustomPath(t *testing.T) {
	s := testServer(t)
	defer s.Close()
	tinyModel(t, "layout")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "test")
	}))
	defer server.Close()
	old := catalog.Sources[0]
	catalog.Sources[0].URL = server.URL + "/{file}"
	t.Cleanup(func() { catalog.Sources[0] = old })
	missing := filepath.Join(t.TempDir(), "unplugged-usb.onnx")
	if _, err := s.Store.DB.Exec("INSERT INTO settings(key,value) VALUES('models.layout',?)", missing); err != nil {
		t.Fatal(err)
	}
	if st := s.model.localModelStatus("layout"); st.State != "failed" || st.CustomPath != missing {
		t.Fatal(st)
	}
	if w := request(t, s, "POST", "/api/local-models/layout/download", nil); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	s.model.downloads.wg.Wait()
	st := s.model.localModelStatus("layout")
	if st.State != "ready" || st.Origin != "downloaded" || st.CustomPath != "" {
		t.Fatalf("expected downloaded ready after clearing broken customPath, got %+v", st)
	}
}
