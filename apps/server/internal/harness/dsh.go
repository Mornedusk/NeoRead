package harness

import (
	"cmp"
	"context"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"neoread.local/server/internal/fault"

	"go.yaml.in/yaml/v3"
)

type dshHarness struct{}

func init()                     { register(dshHarness{}) }
func (dshHarness) ID() string   { return "dsh" }
func (dshHarness) Name() string { return "DeepSeek Harness (dsh)" }
func (dshHarness) Detect(ctx context.Context) Status {
	return detectCLI(ctx, "dsh", filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"))
}

type dshModel struct {
	Provider string `yaml:"provider"`
	Model    string `yaml:"model"`
	Effort   string `yaml:"reasoningEffort,omitempty"`
}

type dshProvider struct {
	Models []struct {
		ID, Name string
		Efforts  yaml.Node `yaml:"reasoningEfforts"`
	}
}

type dshProfile struct {
	Default dshModel
	Custom  *yaml.Node
}

func readDSHProfile() (dshProfile, error) {
	var p dshProfile
	home := os.Getenv("DSH_HOME")
	if home == "" {
		dir, err := os.UserHomeDir()
		if err != nil {
			return p, err
		}
		home = filepath.Join(dir, ".dsh")
	}
	data, err := os.ReadFile(filepath.Join(home, "profiles", "desktop", "cordis.patch.yml"))
	if os.IsNotExist(err) {
		return p, nil
	}
	if err != nil {
		return p, fault.New(fault.ErrorConfiguration, "无法读取 DeepSeek Harness 桌面配置")
	}
	var entries []yaml.Node
	invalid := fault.New(fault.ErrorConfiguration, "DeepSeek Harness 桌面配置格式无效")
	if yaml.Unmarshal(data, &entries) != nil {
		return p, invalid
	}
	for i := range entries {
		var entry struct {
			ID     string
			Config yaml.Node
		}
		if entries[i].Decode(&entry) != nil {
			return p, invalid
		}
		switch entry.ID {
		case "agent-default-model":
			if entry.Config.Decode(&p.Default) != nil {
				return p, invalid
			}
		case "llm-pi-ai":
			// Preserve provider-specific options and credentials without interpreting them.
			p.Custom = &entries[i]
		}
	}
	return p, nil
}

func (dshHarness) Models(context.Context) ([]Model, error) {
	p, err := readDSHProfile()
	if err != nil {
		return nil, err
	}
	var models []Model
	seen := map[string]int{}
	add := func(provider, id, name string, efforts []string) {
		key := provider + "/" + id
		if provider == "" || id == "" || !cliOption.MatchString(key) {
			return
		}
		if name == "" {
			name = key
		}
		if _, ok := seen[key]; !ok {
			seen[key] = len(models)
			models = append(models, Model{})
		}
		models[seen[key]] = Model{ID: key, Name: name, SupportedEfforts: efforts}
	}
	add(p.Default.Provider, p.Default.Model, "", nil)
	// Bundled dsh-deepseek-account catalog. The CLI owns authenticated discovery.
	for _, id := range []string{"deepseek-flash", "deepseek-v4-pro"} {
		add("deepseek-account", id, "", []string{"off", "low", "high", "max"})
	}
	if p.Custom != nil {
		var entry struct {
			Config struct{ Providers map[string]dshProvider }
		}
		if p.Custom.Decode(&entry) != nil {
			return nil, fault.New(fault.ErrorConfiguration, "DeepSeek Harness 自定义模型配置无效")
		}
		for _, provider := range slices.Sorted(maps.Keys(entry.Config.Providers)) {
			for _, m := range entry.Config.Providers[provider].Models {
				var efforts []string
				for j := 0; j+1 < len(m.Efforts.Content); j += 2 {
					efforts = append(efforts, m.Efforts.Content[j].Value)
				}
				add(provider, m.ID, m.Name, efforts)
			}
		}
	}
	return models, nil
}

func (p dshProfile) overlay(r Request, platform string) ([]byte, error) {
	if platform == "windows" {
		platform = "win32"
	}
	entries := []any{
		map[string]any{"id": "authorization", "disabled": false},
		map[string]any{"id": "credentials", "disabled": false},
		map[string]any{"id": "deepseek-account", "disabled": false, "config": map[string]string{"desktopPlatform": platform}},
	}
	if p.Custom != nil {
		entries = append(entries, p.Custom)
	}
	model := p.Default
	if r.Model != "" {
		provider, id, _ := strings.Cut(r.Model, "/")
		if provider == "" || id == "" {
			return nil, fault.New(fault.ErrorConfiguration, "DeepSeek Harness 模型应为 provider/model")
		}
		if provider != model.Provider || id != model.Model {
			model = dshModel{Provider: provider, Model: id}
		}
	}
	if r.Effort != "" {
		model.Effort = r.Effort
	}
	if model.Provider != "" && model.Model != "" {
		entries = append(entries, map[string]any{"id": "agent-default-model", "config": model})
	}
	return yaml.Marshal(entries)
}

func (h dshHarness) Stream(ctx context.Context, r Request, emit func(Event) error) (Result, error) {
	p, err := readDSHProfile()
	if err != nil {
		return Result{}, err
	}
	data, err := p.overlay(r, runtime.GOOS)
	if err != nil {
		return Result{}, err
	}
	file, err := os.CreateTemp("", "neoread-dsh-*.yml")
	if err != nil {
		return Result{}, err
	}
	defer os.Remove(file.Name())
	if !filepath.IsAbs(file.Name()) || strings.ContainsAny(file.Name(), "%\r\n") {
		_ = file.Close()
		return Result{}, fault.New(fault.ErrorConfiguration, "无法使用当前临时目录")
	}
	_, err = file.Write(data)
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		return Result{}, fault.New(fault.ErrorConfiguration, "无法写入 DeepSeek Harness 临时配置")
	}
	args := []string{"--profile", "headless", "--patch", file.Name(), "--json", "--approval-policy", "never"}
	args, cleanup, err := r.attachImageDirectory(args)
	if err != nil {
		return Result{}, err
	}
	defer cleanup()
	args = append(args, "-")
	return streamCLI(ctx, h, r, args, r.FullPrompt(), parseDSH, emit)
}
func parseDSH(s *cliStream, line []byte) error {
	var e struct {
		Type, Text, Message string
		Code                errorCode
		Error               errorDetail
		Reason              struct {
			Kind  string
			Error errorDetail
		}
	}
	if err := decodeEvent(line, &e); err != nil {
		return err
	}
	switch e.Type {
	case "thinking":
		return s.send(Event{Reasoning: e.Text})
	case "text":
		return s.send(Event{Text: e.Text})
	case "final", "error":
		code := string(cmp.Or(e.Reason.Error.Code, e.Error.Code, e.Code))
		kind := fault.ErrorUpstream
		if code == "ACCOUNT_SIGN_IN_REQUIRED" || code == "MISSING_CREDENTIAL" {
			kind = fault.ErrorAuthentication
		}
		if e.Type == "error" || e.Reason.Kind != "completed" || e.Text == "" || kind == fault.ErrorAuthentication {
			message := cmp.Or(e.Reason.Error.Message, e.Error.Message, e.Message, e.Reason.Error.Detail, e.Error.Detail)
			if code != "" && message != "" {
				message = code + ": " + message
			}
			return cliError(kind, message, code)
		}
		return s.finish(e.Text)
	}
	return nil
}
