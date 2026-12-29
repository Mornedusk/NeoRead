package neoread

import (
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"os"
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

func (s *translationService) translationPrevious(documentID string, paragraphs []translationParagraph) (map[translationKey]bool, error) {
	ids := make([]string, len(paragraphs))
	for i, paragraph := range paragraphs {
		ids[i] = paragraph.BlockID
	}
	rows, err := s.Store.DB.Query("SELECT block_id,source_hash FROM translation_previous WHERE document_id=? AND block_id IN (SELECT value FROM json_each(?))", documentID, jsonText(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	previous := map[translationKey]bool{}
	for rows.Next() {
		var block, hash string
		if err := rows.Scan(&block, &hash); err != nil {
			return nil, err
		}
		previous[translationKey{block, hash}] = true
	}
	return previous, rows.Err()
}

func (s *translationService) submitRestart(id string, requireProvider bool) (Processing, error) {
	var p Processing
	lock := s.annotation.annotationRecoveryLock(id)
	if !lock.TryLock() {
		return p, translationRejection{409, "正在检查批注，请稍后重新翻译"}
	}
	defer lock.Unlock()
	config := s.aiConfig()
	providerReady := config.ready(config.translationProvider())
	defer s.queue.control.lock(id)()
	d, err := s.Store.ActiveDocument(id)
	if err != nil {
		return p, translationRejection{404, "文档不存在"}
	}
	if requireProvider && !providerReady {
		return p, translationRejection{409, "请先配置并检测翻译模型"}
	}
	if requireProvider && d.ByChapter {
		return p, translationRejection{400, "图书请按章节翻译"}
	}
	if !requireProvider && s.tasks.busy(id) {
		return p, translationRejection{409, "文档正在处理，请稍后重试"}
	}
	var options translationRunOptions
	if providerReady {
		options = snapshotTranslationOptions(config)
	}
	options.Automatic = !requireProvider
	var settings string
	if options.Automatic {
		if err = s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&settings); err != nil && err != sql.ErrNoRows {
			return p, err
		}
	}
	// Recheck admission and the manifest after the previous worker exits.
	for {
		p, err = s.Store.processing(id)
		if err != nil {
			return p, err
		}
		if p.Status != "complete" && p.Status != "paused" && p.Status != "failed" && p.Status != "waiting" {
			return p, translationRejection{409, "请等待当前翻译完成后再重新翻译"}
		}
		m, readErr := s.readLayout(id)
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return p, readErr
		}
		if s.queue.activeTask(id) != nil {
			s.queue.join(id)
			continue
		}
		if options.Automatic {
			p.AutoTranslateMaxPages = initialDocumentProcessing(d, settings).AutoTranslateMaxPages
		}
		if err = s.queueRetranslation(p, m, options); err != nil {
			return p, err
		}
		return s.Store.processing(id)
	}
}

func (s *translationService) queueRetranslation(p Processing, m layoutManifest, options translationRunOptions) error {
	options.LayoutRun, options.LayoutReady = id(), false
	defer s.Store.processingLocks.lock(p.DocumentID)()
	current, err := s.Store.processing(p.DocumentID)
	if err != nil {
		return err
	}
	p = mergeProcessing(current, p, controlProgress)
	var previousItems []TranslationBlock
	if len(m.Blocks) > 0 {
		previousItems, err = s.translations(p.DocumentID, m)
		if err != nil {
			return err
		}
	}
	p.deferredOCR = nil
	p.TranslationBlocks = nil
	p.TranslationScopeKind = ""
	p.Enabled, p.Retranslating = true, true
	if !options.Automatic {
		p.AutoTranslateMaxPages = nil
	}
	p.ManualTranslation, p.Chapter = false, nil
	p.Phase, p.Status, p.Detail = "translating", "queued", "等待重新解析版面"
	p.StartedAt, p.CompletedAt, p.Warning = "", "", ""
	if m.Pages > 0 {
		p.PagesTotal = m.Pages
	}
	p.beginReparse()
	return s.commitTranslationPlan(translationPlan{state: p, restart: &options, previous: previousItems})
}

// The restart keeps its translation queue slot, but only layout has work
// until the replacement manifest and its work rows are published together.
func (p *Processing) beginReparse() {
	p.Reparsing = true
	p.PagesDone = 0
	p.WaitReason = ""
	p.Translating, p.Converting = nil, nil
	p.ConversionsPaused = false
	p.TranslationsDone, p.TranslationsTotal = 0, 0
	p.ConversionsDone, p.ConversionsFailed, p.ConversionsTotal = 0, 0, 0
}
