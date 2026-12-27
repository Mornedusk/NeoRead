package neoread

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
)

// PrepareStartupSettings snapshots the theme before recovery can occupy the
// store's single database connection. Read errors must not become a wrong theme.
func (s *serviceContext) PrepareStartupSettings() error {
	var value string
	err := s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		value = "{}"
	} else if err != nil {
		return err
	}
	if !json.Valid([]byte(value)) {
		return errors.New("保存的主题设置无效")
	}
	s.startupSettings = json.RawMessage(value)
	return nil
}

func (s *serviceContext) registerSettings(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/settings", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("startup") == "1" && len(s.startupSettings) > 0 {
			respond(w, 200, s.startupSettings)
			return
		}
		var value string
		err := s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&value)
		if err != nil {
			respond(w, 200, map[string]any{})
			return
		}
		respond(w, 200, json.RawMessage(value))
	})
	mux.HandleFunc("PUT /api/settings", func(w http.ResponseWriter, r *http.Request) {
		var v map[string]any
		if !decode(w, r, &v) {
			return
		}
		if value, exists := v["documentContextTokens"]; exists {
			n, ok := value.(float64)
			if !ok || (n != 0 && n < 8192) || n > 1048576 || n != float64(int(n)) {
				fail(w, 400, "文档上下文上限须为 0（自动）或 8192—1048576 的整数")
				return
			}
		}
		if value, exists := v["autoTranslatePDF"]; exists {
			if _, ok := value.(bool); !ok {
				fail(w, 400, "自动翻译设置必须为布尔值")
				return
			}
		}
		if value, exists := v["autoTranslateMaxPages"]; exists {
			n, ok := value.(float64)
			if !ok || n < 0 || n > 150 || n != float64(int(n)) || int(n)%10 != 0 {
				fail(w, 400, "自动翻译页数须为 0—150 之间的 10 的整数倍")
				return
			}
		}
		if value, exists := v["primaryLanguage"]; exists {
			language, ok := value.(string)
			if !ok || !validPrimaryLanguage(language) {
				fail(w, 400, "首语言须为 zh 或 en")
				return
			}
		}
		// Confidence saved under the old key predates the 0.25 default.
		delete(v, "layoutPanelConfidence")
		// Documents always open in tabs; the old switch is no longer read.
		delete(v, "documentTabs")
		if value, exists := v["figurePanelConfidence"]; exists {
			n, ok := value.(float64)
			if !ok || n < minLayoutPanelConfidence || n > maxLayoutPanelConfidence {
				fail(w, 400, "子图置信度须在 0.2—0.5 之间")
				return
			}
		}
		if value, exists := v["textTranslationConcurrency"]; exists {
			n, ok := value.(float64)
			if !ok || n < minTextConcurrency || n > maxTextConcurrency || n != float64(int(n)) {
				fail(w, 400, "文本翻译并发数须为 1—5 的整数")
				return
			}
		}
		b, _ := json.Marshal(v)
		_, err := s.Store.DB.Exec("INSERT INTO settings VALUES('neoread',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", string(b))
		if err != nil {
			fail(w, 500, "设置保存失败")
			return
		}
		respond(w, 200, v)
	})
}
