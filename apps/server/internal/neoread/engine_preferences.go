package neoread

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"

	"neoread.local/server/internal/vision"
)

const maxEnginePreferenceBytes = 4 << 10

var errInvalidPreference = errors.New("请选择有效的计算设备和并发槽数")

// Files and PUT requests have the same complete, case-sensitive schema.
// Tokenizing keys rejects duplicates (including escaped aliases) before
// decoding a value. A null pointer cannot stand in for an explicit zero.
func decodeEnginePreference(r io.Reader) (vision.EnginePreference, error) {
	var pref vision.EnginePreference
	data, err := io.ReadAll(io.LimitReader(r, maxEnginePreferenceBytes+1))
	if err != nil {
		return pref, err
	}
	if len(data) > maxEnginePreferenceBytes {
		return pref, errInvalidPreference
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return pref, errInvalidPreference
	}
	var device *string
	var slots *int
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return pref, errInvalidPreference
		}
		switch key {
		case "device":
			if device != nil || d.Decode(&device) != nil || device == nil {
				return pref, errInvalidPreference
			}
		case "slots":
			if slots != nil || d.Decode(&slots) != nil || slots == nil {
				return pref, errInvalidPreference
			}
		default:
			return pref, errInvalidPreference
		}
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') || device == nil || slots == nil {
		return pref, errInvalidPreference
	}
	if _, err := d.Token(); err != io.EOF {
		return pref, errInvalidPreference
	}
	pref = vision.EnginePreference{Device: *device, Slots: *slots}
	if pref.Validate() != nil {
		return vision.EnginePreference{}, errInvalidPreference
	}
	return pref, nil
}

type enginePreferences struct {
	library, dir string
	state        string
	loadFailure  string
}

func (p *enginePreferences) path() (string, error) {
	dir, _, err := privateDirectory(p.library, p.dir, true)
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, "preferences.json")
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return path, nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("invalid preference file")
	}
	return path, nil
}

func loadEnginePreferences(store *Store) (*enginePreferences, vision.EnginePreference) {
	auto := vision.EnginePreference{Device: "auto"}
	p := &enginePreferences{state: "unavailable", loadFailure: "unsafe_directory"}
	if store == nil {
		return p, auto
	}
	p.library = store.Root
	dir, explicit := os.LookupEnv("NEOREAD_ENGINE_DIR")
	if !explicit {
		home, err := os.UserConfigDir()
		if err != nil {
			return p, auto
		}
		dir = filepath.Join(home, "NeoRead", "local-engine")
	}
	p.dir = dir
	path, err := p.path()
	if err != nil {
		return p, auto
	}
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		p.state, p.loadFailure = "ok", ""
		return p, auto
	}
	p.loadFailure = "read_failed"
	if err != nil {
		return p, auto
	}
	defer f.Close()
	pref, err := decodeEnginePreference(f)
	if errors.Is(err, errInvalidPreference) {
		p.state, p.loadFailure = "invalid", "invalid_config"
		return p, auto
	}
	if err != nil {
		return p, auto
	}
	p.state, p.loadFailure = "ok", ""
	return p, pref
}

func (p *enginePreferences) save(pref vision.EnginePreference) error {
	if p.state == "unavailable" {
		return errors.New("本机引擎设置不可用")
	}
	if err := pref.Validate(); err != nil {
		return err
	}
	path, err := p.path()
	if err != nil {
		return err
	}
	data, err := json.Marshal(pref)
	if err != nil {
		return err
	}
	return atomicFile(path, data)
}
