package neoread

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"neoread.local/server/internal/vision"
)

const defaultEngineJSON = `{"device":"auto","slots":0}`

func TestEnginePreferenceDecoder(t *testing.T) {
	for _, bad := range []string{
		"", "null", "[]", "{}", `{"device":"cpu"}`, `{"slots":0}`, `{"device":null,"slots":0}`, `{"device":"cpu","slots":null}`,
		`{"Device":"cpu","slots":0}`, `{"device":"cpu","slots":0,"extra":1}`, `{"device":"auto","device":"cpu","slots":0}`,
		`{"device":"cpu","slots":1,"\u0073lots":2}`, `{"device":"cpu","slots":1.0}`, `{"device":"cpu","slots":"1"}`,
		`{"device":"gpu-deadbeef","slots":1}`, `{"device":"cpu","slots":13}`, `{"device":"cpu","slots":-1}`,
		defaultEngineJSON + " {}", defaultEngineJSON + "x", defaultEngineJSON + strings.Repeat(" ", 4097-len(defaultEngineJSON)),
	} {
		if _, err := decodeEnginePreference(strings.NewReader(bad)); err != errInvalidPreference {
			t.Errorf("accepted %q: %v", bad, err)
		}
	}
	if got, err := decodeEnginePreference(strings.NewReader(defaultEngineJSON + strings.Repeat(" ", 4096-len(defaultEngineJSON)))); err != nil || got.Device != "auto" {
		t.Error(got, err)
	}
}

func TestEnginePreferencesDirectory(t *testing.T) {
	store := &Store{Root: t.TempDir()}
	for _, dir := range []string{"", "relative", store.Root, filepath.Join(store.Root, "child")} {
		t.Setenv("NEOREAD_ENGINE_DIR", dir)
		p, pref := loadEnginePreferences(store)
		if p.state != "unavailable" || pref.Device != "auto" || p.save(pref) == nil {
			t.Fatal(dir, p)
		}
	}
	home := t.TempDir()
	for _, name := range []string{"AppData", "HOME", "XDG_CONFIG_HOME"} {
		t.Setenv(name, home)
	}
	if err := os.Unsetenv("NEOREAD_ENGINE_DIR"); err != nil {
		t.Fatal(err)
	}
	root, err := os.UserConfigDir()
	if err != nil || !containsPath(home, root) {
		t.Fatal(root, err)
	}
	p, auto := loadEnginePreferences(store)
	if p.state != "ok" || p.dir != filepath.Join(root, "NeoRead", "local-engine") || auto.Device != "auto" {
		t.Fatal(p, auto)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "preferences.json")); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	pref := vision.EnginePreference{Device: "cpu", Slots: 12}
	if err := p.save(pref); err != nil {
		t.Fatal(err)
	}
	if _, got := loadEnginePreferences(&Store{Root: t.TempDir()}); got != pref {
		t.Fatal(got)
	}
	t.Setenv("NEOREAD_ENGINE_DIR", t.TempDir())
	if _, got := loadEnginePreferences(store); got != auto {
		t.Fatal(got)
	}
}

func TestEnginePreferencesRejectRedirects(t *testing.T) {
	store := &Store{Root: t.TempDir()}
	dir := t.TempDir()
	link := filepath.Join(dir, "redirect")
	if runtime.GOOS == "windows" {
		if out, err := exec.CommandContext(t.Context(), "cmd.exe", "/c", "mklink", "/J", link, store.Root).CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
	} else if err := os.Symlink(store.Root, link); err != nil {
		t.Fatal(err)
	}
	for _, dest := range []string{link, filepath.Join(link, "child")} {
		t.Setenv("NEOREAD_ENGINE_DIR", dest)
		p, pref := loadEnginePreferences(store)
		if p.state != "unavailable" || p.save(pref) == nil {
			t.Fatal(dest, p)
		}
	}
	if _, err := os.Stat(filepath.Join(store.Root, "child")); !os.IsNotExist(err) {
		t.Fatal("created inside library", err)
	}
	t.Setenv("NEOREAD_ENGINE_DIR", dir)
	p, pref := loadEnginePreferences(store)
	if p.state != "ok" {
		t.Fatal(p)
	}
	if err := os.Rename(link, filepath.Join(dir, "preferences.json")); err != nil {
		t.Fatal(err)
	}
	if p.save(pref) == nil {
		t.Fatal("replaced junction")
	}
	if p, _ := loadEnginePreferences(store); p.state != "unavailable" {
		t.Fatal(p)
	}
}
