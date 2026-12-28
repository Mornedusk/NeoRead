package harness

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type Adapter interface {
	ID() string
	Name() string
	Detect(context.Context) Status
	Models(context.Context) ([]Model, error)
	Stream(context.Context, Request, func(Event) error) (Result, error)
}
type Status struct {
	file      *File
	Available bool   `json:"available"`
	Binary    string `json:"binary"`
	Detail    string `json:"detail"`
}
type Request struct {
	SystemPrompt, Prompt         string
	Images                       [][]byte
	SourceOnly, Chat             bool
	Model, Effort, WorkDirectory string
}

// Reader chat can use web tools even without a bound work directory.
func (r Request) textOnly() bool {
	return !r.Chat && r.WorkDirectory == "" && len(r.Images) == 0
}

type Model struct {
	Provider         string   `json:"provider"`
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	SupportedEfforts []string `json:"supportedEfforts,omitempty"`
	ContextWindow    int      `json:"contextWindow,omitempty"`
}

type Kind string
type Definition struct {
	Name string
	Bind func(Target) Adapter
}

// A fresh value per service. Definitions never hold user choices.
type Catalog map[Kind]Definition

func Builtins() Catalog {
	return Catalog{
		"agy":    {"Antigravity (agy)", func(t Target) Adapter { return agyHarness{t} }},
		"claude": {"Claude Code", func(t Target) Adapter { return claudeHarness{t} }},
		"codex":  {"Codex", func(t Target) Adapter { return codexHarness{t} }},
		"dsh":    {"DeepSeek Harness (dsh)", func(t Target) Adapter { return dshHarness{t} }},
	}
}

type File struct {
	Path, Real, Identity string
}
type Target struct {
	EntryID, Label string
	File           File
}

func (t Target) ID() string   { return t.EntryID }
func (t Target) Name() string { return t.Label }
func (t Target) Detect(context.Context) Status {
	st := Status{Binary: t.File.Path, Detail: "需重新定位助手程序"}
	if t.File.Path == "" {
		return st
	}
	f, err := Inspect(t.File.Path)
	if err != nil {
		st.Detail = err.Error()
		return st
	}
	if f != t.File {
		st.Detail = "程序已变化，请编辑并重新确认路径"
		return st
	}
	return Status{Available: true, Binary: f.Path, Detail: "已安装", file: &f}
}

// Capture the selected path as well as the actual file behind any links.
// Execution never falls back to a similarly named command on PATH.
func Inspect(path string) (File, error) {
	if !filepath.IsAbs(path) || strings.ContainsAny(path, "\x00\r\n") {
		return File{}, errors.New("请填写可执行文件的绝对路径")
	}
	path = filepath.Clean(path)
	if err := checkPath(path); err != nil {
		return File{}, err
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return File{}, errors.New("找不到程序或无权访问")
	}
	if err := checkPath(real); err != nil {
		return File{}, err
	}
	info, err := os.Stat(real)
	if err != nil || !info.Mode().IsRegular() {
		return File{}, errors.New("请选择普通可执行文件")
	}
	key, err := fileID(real, info)
	if err != nil {
		return File{}, err
	}
	return File{path, real, fmt.Sprintf("%s:%d:%d", key, info.Size(), info.ModTime().UnixNano())}, nil
}

func Discover(kind Kind) []File {
	dirs := filepath.SplitList(os.Getenv("PATH"))
	home, _ := os.UserHomeDir()
	names := []string{string(kind)}
	if runtime.GOOS == "windows" {
		names = []string{string(kind) + ".exe", string(kind) + ".cmd", string(kind) + ".bat"}
		local := os.Getenv("LOCALAPPDATA")
		dirs = append(dirs, map[Kind]string{
			"agy":    filepath.Join(local, "agy", "bin"),
			"claude": filepath.Join(home, ".local", "bin"),
			"codex":  filepath.Join(os.Getenv("APPDATA"), "npm"),
			"dsh":    filepath.Join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
		}[kind])
	} else {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin")
	}
	var out []File
	seen := map[string]bool{}
	for _, dir := range dirs {
		if !filepath.IsAbs(dir) {
			continue
		}
		for _, name := range names {
			f, err := Inspect(filepath.Join(dir, name))
			if err == nil && !seen[f.Identity] {
				seen[f.Identity] = true
				out = append(out, f)
			}
		}
	}
	return out
}
