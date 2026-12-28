package neoread

import (
	"database/sql"
	"encoding/json"
	"maps"
	"net/http"
)

// Task choices and layout progress are persisted. Connections, capabilities
// and secrets come from the configured provider when the job runs or resumes.
type translationRunOptions struct {
	// One full layout parse per explicit restart; retries resume the same run.
	LayoutRun      string `json:"layoutRun,omitempty"`
	LayoutReady    bool   `json:"layoutReady,omitempty"`
	Automatic      bool   `json:"automatic,omitempty"`
	BindingVersion string `json:"bindingVersion,omitempty"`
	Provider       string `json:"provider"`
	Model          string `json:"model"`
	Effort         string `json:"effort"`
	Prompt         string `json:"prompt"`
}

func snapshotTranslationOptions(c AIConfig) translationRunOptions {
	c.Primary = c.translationProvider()
	model := c.TranslationModels[c.Primary]
	o := translationRunOptions{BindingVersion: c.entry(c.Primary).BindingVersion, Provider: c.Primary, Model: model, Effort: c.TranslationEfforts[c.Primary][model]}
	if c.TranslationPrompt != nil {
		o.Prompt = *c.TranslationPrompt
	}
	return o
}

func (o *translationRunOptions) apply(c AIConfig) AIConfig {
	if o == nil || o.Automatic || o.Provider == "" {
		return c
	}
	c.TranslationPaused = o.BindingVersion != "" && c.entry(o.Provider).BindingVersion != o.BindingVersion
	c.TranslationProvider = o.Provider
	c.TranslationModels = maps.Clone(c.TranslationModels)
	if c.TranslationModels == nil {
		c.TranslationModels = map[string]string{}
	}
	c.TranslationModels[o.Provider] = o.Model
	c.TranslationEfforts = maps.Clone(c.TranslationEfforts)
	if c.TranslationEfforts == nil {
		c.TranslationEfforts = map[string]map[string]string{}
	}
	c.TranslationEfforts[o.Provider] = maps.Clone(c.TranslationEfforts[o.Provider])
	if c.TranslationEfforts[o.Provider] == nil {
		c.TranslationEfforts[o.Provider] = map[string]string{}
	}
	c.TranslationEfforts[o.Provider][o.Model] = o.Effort
	c.TranslationPrompt = &o.Prompt
	return c
}

func (s *translationService) retranslationOptions(p *Processing) (*translationRunOptions, error) {
	if !p.Retranslating {
		return nil, nil
	}
	var body string
	if err := s.Store.DB.QueryRow("SELECT options FROM translation_restarts WHERE document_id=?", p.DocumentID).Scan(&body); err != nil {
		return nil, err
	}
	var options translationRunOptions
	if err := json.Unmarshal([]byte(body), &options); err != nil {
		return nil, err
	}
	return &options, nil
}

func (s *translationService) translationPrevious(documentID string, paragraphs []translationParagraph) (map[string]bool, error) {
	ids := make([]string, len(paragraphs))
	for i, paragraph := range paragraphs {
		ids[i] = paragraph.BlockID
	}
	rows, err := s.Store.DB.Query("SELECT block_id,source_hash FROM translation_previous WHERE document_id=? AND block_id IN (SELECT value FROM json_each(?))", documentID, jsonText(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	previous := map[string]bool{}
	for rows.Next() {
		var block, hash string
		if err := rows.Scan(&block, &hash); err != nil {
			return nil, err
		}
		previous[block+":"+hash] = true
	}
	return previous, rows.Err()
}

func (s *translationService) requestRetranslation(w http.ResponseWriter, r *http.Request) {
	s.requestReparseAndTranslation(w, r, true)
}

func (s *translationService) requestReparseAndTranslation(w http.ResponseWriter, r *http.Request, requireProvider bool) {
	lock := s.annotation.annotationRecoveryLock(r.PathValue("id"))
	if !lock.TryLock() {
		fail(w, 409, "正在检查批注，请稍后重新翻译")
		return
	}
	defer lock.Unlock()
	config := s.aiConfig()
	providerReady := config.ready(config.translationProvider())
	if requireProvider && !providerReady {
		fail(w, 409, "请先配置并检测翻译模型")
		return
	}
	s.queue.control.Lock()
	defer s.queue.control.Unlock()
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil || d.DeletedAt != "" {
		fail(w, 404, "文档不存在")
		return
	}
	if d.Type != "pdf" {
		fail(w, 400, "文档不支持重新解析并翻译")
		return
	}
	if requireProvider && (d.Type != "pdf" || d.ByChapter) {
		fail(w, 400, "图书请按章节翻译")
		return
	}
	if !requireProvider && s.tasks.busy(d.ID) {
		fail(w, 409, "文档正在处理，请稍后重试")
		return
	}
	var policy Processing
	if !requireProvider {
		var settings string
		if err = s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&settings); err != nil && err != sql.ErrNoRows {
			fail(w, 500, "无法读取翻译设置")
			return
		}
		policy = initialDocumentProcessing(d, settings)
	}
	m, _ := s.readLayout(d.ID)
	s.queue.mu.Lock()
	p, err := s.Store.processing(d.ID)
	if err != nil || (p.Status != "complete" && p.Status != "paused" && p.Status != "failed" && p.Status != "waiting") {
		s.queue.mu.Unlock()
		fail(w, 409, "请等待当前翻译完成后再重新翻译")
		return
	}
	s.queue.joinLocked(d.ID)
	defer s.queue.mu.Unlock()
	// Joining prevents a previous worker's delayed results from replacing this run.
	p, err = s.Store.processing(d.ID)
	if err == nil {
		var options translationRunOptions
		if providerReady {
			options = snapshotTranslationOptions(config)
		}
		options.Automatic = !requireProvider
		if options.Automatic {
			p.AutoTranslateMaxPages = policy.AutoTranslateMaxPages
		}
		err = s.queueRetranslation(p, m, options)
	}
	if err != nil {
		fail(w, 409, "无法开始重新翻译："+err.Error())
		return
	}
	p, err = s.Store.processing(d.ID)
	if err != nil {
		fail(w, 500, "无法读取翻译任务")
		return
	}
	status := http.StatusOK
	if !requireProvider {
		status = http.StatusAccepted
	}
	respond(w, status, p)
}

func (s *translationService) queueRetranslation(p Processing, m translationInput, options translationRunOptions) error {
	options.LayoutRun, options.LayoutReady = id(), false
	var previousItems []TranslationBlock
	var err error
	if m != nil {
		previousItems, err = s.translations(p.DocumentID, m)
		if err != nil {
			return err
		}
	}
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	s.Store.processingWriteMu.Lock()
	defer s.Store.processingWriteMu.Unlock()
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = captureAnnotationAnchors(tx, p.DocumentID, previousItems); err != nil {
		return err
	}
	if _, err = tx.Exec(`INSERT INTO translation_previous(document_id,block_id,source_hash,body)
SELECT document_id,block_id,source_hash,body FROM translations WHERE document_id=? AND status='complete'
ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET body=excluded.body`, p.DocumentID); err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT INTO translation_restarts(document_id,options) VALUES(?,?) ON CONFLICT(document_id) DO UPDATE SET options=excluded.options", p.DocumentID, jsonText(options)); err != nil {
		return err
	}
	p.TranslationBlocks = nil
	p.TranslationScopeKind = ""
	p.Enabled, p.Retranslating = true, true
	if !options.Automatic {
		p.AutoTranslateMaxPages = nil
	}
	p.ManualTranslation, p.Chapter = false, nil
	p.Phase, p.Status, p.Detail = "translating", "queued", "等待重新解析版面"
	p.CompletedAt, p.Warning = "", ""
	p.TranslationsDone, p.TranslationsTotal = translationCounts(previousItems)
	p.Translating = &ProcessingStage{Status: "queued", Detail: "等待重新解析版面"}
	p.UpdatedAt = now()
	if _, err = tx.Exec("UPDATE document_processing SET phase=?,status=?,body=? WHERE document_id=?", p.Phase, p.Status, jsonText(p), p.DocumentID); err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT INTO annotation_recovery(document_id,checked) VALUES(?,0) ON CONFLICT(document_id) DO UPDATE SET checked=0", p.DocumentID); err != nil {
		return err
	}
	return tx.Commit()
}
