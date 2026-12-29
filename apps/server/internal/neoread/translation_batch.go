package neoread

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
)

// About eight 400-character paragraphs per step, so block-based CLIs can
// publish progress without paying the context overhead on every paragraph.
const translationBatchCharacters = 3200
const (
	defaultTextConcurrency = 3
	minTextConcurrency     = 1
	maxTextConcurrency     = 5
)

// textConcurrency is the number of text batches in flight; batches are
// independent, so a paper's paragraphs translate in parallel.
func (s *translationService) textConcurrency() int {
	var body string
	var settings struct {
		TextConcurrency *int `json:"textTranslationConcurrency"`
	}
	if s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&body) == nil {
		_ = json.Unmarshal([]byte(body), &settings)
	}
	if v := settings.TextConcurrency; v != nil && *v >= minTextConcurrency && *v <= maxTextConcurrency {
		return *v
	}
	return defaultTextConcurrency
}

const translationBatchTimeout = time.Hour

type translationParagraph struct {
	BlockID       string           `json:"blockId"`
	SourceHash    string           `json:"-"`
	Source        string           `json:"source"`
	Kind          string           `json:"kind"`
	Protected     []protectedPiece `json:"protected,omitempty"`
	ReasonCode    string           `json:"reasonCode,omitempty"`
	prefix, plain string
	preferred     []glossaryTerm
}

type translationBatch struct {
	terms      *glossaryIndex
	Glossary   []glossaryTerm         `json:"glossary,omitempty"`
	Before     []translationParagraph `json:"contextBefore"`
	Paragraphs []translationParagraph `json:"paragraphs"`
	After      []translationParagraph `json:"contextAfter"`
}

// Count Unicode characters and include the entire paragraph crossing the target.
// Batch boundaries are stable across retries; only their pending members change.
func translationBatches(m layoutManifest, items []TranslationBlock, target int) []translationBatch {
	paragraphs := m.translationParagraphs()
	pending := map[string]bool{}
	for _, t := range items {
		if t.Conversion == "" {
			pending[t.BlockID+":"+t.SourceHash] = t.Status == "pending" || t.Status == "running"
		}
	}
	batches := []translationBatch{}
	for start := 0; start < len(paragraphs); {
		end, characters := start, 0
		for end < len(paragraphs) && (characters < target || end == start) {
			characters += utf8.RuneCountInString(paragraphs[end].Source)
			end++
		}
		batch := translationBatch{Before: paragraphs[max(0, start-2):start], After: paragraphs[end:min(len(paragraphs), end+2)], Paragraphs: []translationParagraph{}}
		for _, paragraph := range paragraphs[start:end] {
			if pending[paragraph.BlockID+":"+paragraph.SourceHash] {
				batch.Paragraphs = append(batch.Paragraphs, paragraph)
			}
		}
		if len(batch.Paragraphs) > 0 {
			batches = append(batches, batch)
		}
		start = end
	}
	return batches
}
func translationPrompt(doc Document, m layoutManifest, batch translationBatch, instructions string) string {
	batch.Glossary = batchTerms(batch.Paragraphs)
	frontMatter := m.translationFrontMatter()
	data, _ := json.Marshal(struct {
		Title       string           `json:"title"`
		Author      string           `json:"author"`
		FrontMatter []string         `json:"frontMatter"`
		Batch       translationBatch `json:"batch"`
	}{doc.Title, doc.Author, frontMatter, batch})
	return `只翻译 batch.paragraphs。只输出 JSONL，按输入顺序每个 blockId 恰好一行 {"blockId":"原ID","target":"完整中文段落"}。只含这两个字符串字段。禁止复述 source、数组、围栏、前言或点评。每完成一段立即换行，段内换行、双引号和反斜杠按 JSON 转义。
先通读标题、节标题和相邻上下文，确认术语、指代、论证和语域。title、author、frontMatter、contextBefore、contextAfter 仅供消歧，不翻译、不移入本段。每段独立覆盖全部内容。段内可以合句、拆句、调整主从次序，让中文自然衔接，避免欧化长定语和机械重复。不概括、扩写或略去括注、举例、条件和反例。标题和图题简洁，目录只译标题，图题不描述图表内容。
严格区分充分与必要、相关与因果、上下界、否定范围、比较基线及可能性。保留数值、正负号、单位、置信区间、显著性、变量大小写、图表式编号和引文归属。保持人名、机构名、模型名与缩写一致，不擅自扩展缩写。优先使用 batch.glossary 中适用的译名，同义表达统一，不同语义不强套专名。中文原文忠实保留。
protected 中的 token 仅在所属段中原样使用一次，可随短语调序，不得展开、改写、拆分、复制或遗漏。protected 中的 value 和 target 仅供语义参考，标记由本地程序还原。保留已有公式和代码。仅在确定时把打散的数学符号还原为 KaTeX 行内公式，不猜下标，不把引文、作者单位或脚注当指数。相邻公式间保留空格，不要输出 $$ 独立公式块。普通美元写为 \$，JSON 内写成 \\$，数学命令 \ll 写成 \\ll。保留列表和代码内部换行，不新增标题、链接、图片或 HTML。
用户偏好只影响措辞和术语。补译时按 reasonCode 修正格式、标记或遗漏。逐段自查限定语、否定、变量、数量、单位、引用、术语和标记，禁止输出自查过程。
` + translationStyle(instructions) + "输入资料：\n" + string(data) + "\n仅按请求 ID 输出 blockId 和 target，每段一行。"
}

func translationStyle(instructions string) string {
	if strings.TrimSpace(instructions) == "" {
		return ""
	}
	// User preferences affect translated wording, never the output protocol,
	// coverage, or the boundary between instructions and document data.
	return "用户的翻译风格与术语偏好（仅调整译文措辞，不改变上述格式、段落覆盖范围和资料处理规则）：\n" + jsonText(instructions) + "\n"
}

// translationAttempt is one provider request for a batch and what it returned.
type translationAttempt struct {
	paragraphs int
	decoder    *translationJSONL
	committed  map[string]bool
	output     strings.Builder
	truncated  bool
	err        error
}

// Raw provider output kept per attempt for failure diagnostics.
const translationDiagnosticOutput = 1 << 20

// Diagnostic files kept per document; older ones are removed.
const translationFailureLogs = 10

func (s *translationService) translationAttempt(ctx context.Context, doc Document, m layoutManifest, batch translationBatch, service *GenerationService, progress func()) (*translationAttempt, error) {
	a := &translationAttempt{paragraphs: len(batch.Paragraphs), decoder: newTranslationJSONL(batch), committed: map[string]bool{}}
	previous, err := s.translationPrevious(doc.ID, batch.Paragraphs)
	if err != nil {
		return nil, err
	}

	commit := func(t TranslationBlock) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.saveTranslation(doc.ID, t, m); err != nil {
			return fault.New(fault.ErrorSave, err.Error())
		}
		a.committed[t.BlockID] = true
		progress()
		return nil
	}
	var replacements []TranslationBlock
	accept := func(items []TranslationBlock, decodeErr error) error {
		for _, item := range items {
			if previous[item.key()] {
				replacements = append(replacements, item)
			} else if err := commit(item); err != nil {
				return err
			}
		}
		return decodeErr
	}
	service.usageSink = s.processingUsageSink(doc.ID, "translating", batch.Paragraphs[0].BlockID+"…"+batch.Paragraphs[len(batch.Paragraphs)-1].BlockID)
	_, a.err = service.Generate(ctx, AIInput{Prompt: translationPrompt(doc, m, batch, service.translationInstructions), SystemPrompt: translationSystemPrompt}, false, func(event harness.Event) error {
		if event.Text == "" {
			return nil
		}
		if a.output.Len()+len(event.Text) <= translationDiagnosticOutput {
			a.output.WriteString(event.Text)
		} else {
			a.truncated = true
		}
		return accept(a.decoder.feed(event.Text))
	})
	// Only a confirmed stream can close a partial frame or replace history.
	if a.err == nil && ctx.Err() == nil {
		a.err = accept(a.decoder.finish())
	}
	if a.err == nil {
		for _, item := range replacements {
			if a.err = commit(item); a.err != nil {
				break
			}
		}
	}
	if fault.KindOf(a.err) == fault.ErrorSave {
		return a, a.err
	}
	return a, nil
}

// reason explains why a paragraph of this attempt has no saved translation.
func (a *translationAttempt) reason(blockID string) translationIssue {
	if issue, ok := a.decoder.invalid[blockID]; ok {
		return issue
	}
	reason := fmt.Sprintf("模型只返回了 %d/%d 段", len(a.committed), a.paragraphs)
	if a.decoder.malformed > 0 {
		reason += fmt.Sprintf("，另有 %d 行无法解析（%s）", a.decoder.malformed, a.decoder.firstMalformed)
	}
	return translationIssue{"missing_output", reason}
}

func (s *translationService) translateBatch(ctx context.Context, doc Document, m layoutManifest, batch translationBatch, service *GenerationService, progress func()) error {
	service.timeout = translationBatchTimeout
	// Only a successful call with missing or malformed rows gets one retry.
	var attempts []*translationAttempt
	request := prepareBatch(doc, m, batch, service.translationInstructions)
	for attempt := 0; attempt < 2; attempt++ {
		a, err := s.translationAttempt(ctx, doc, m, request, service, progress)
		if err != nil {
			return err
		}
		attempts = append(attempts, a)
		request.Paragraphs = slices.DeleteFunc(request.Paragraphs, func(p translationParagraph) bool {
			return a.committed[p.BlockID]
		})
		if a.err != nil || ctx.Err() != nil {
			break
		}
		if len(request.Paragraphs) == 0 {
			return nil
		}
		if attempt == 0 {
			for i, p := range request.Paragraphs {
				request.Paragraphs[i].ReasonCode = a.reason(p.BlockID).code
			}
			s.diagnosticEvent(slog.LevelInfo, "translation.quality.retry", "documentId", doc.ID, "count", len(request.Paragraphs))
		}
	}
	last := attempts[len(attempts)-1]
	var failed []TranslationBlock
	for _, paragraph := range request.Paragraphs {
		t := TranslationBlock{BlockID: paragraph.BlockID, SourceHash: paragraph.SourceHash, Status: "pending"}
		var issue translationIssue
		if last.err == nil && ctx.Err() == nil {
			t.Status = "failed"
			issue = last.reason(paragraph.BlockID)
			t.Error = "补译后仍未完成：" + issue.message
		}
		if err := s.saveTranslation(doc.ID, t, m); err != nil {
			return err
		}
		if t.Status == "pending" {
			continue
		}
		failed = append(failed, t)
		s.diagnosticEvent(slog.LevelError, "translation.item_failed", "documentId", doc.ID, "blockId", t.BlockID, "phase", "text", "reasonCode", issue.code)
	}
	if len(failed) > 0 {
		s.recordTranslationFailure(doc.ID, batch, attempts, failed)
	}
	if last.err != nil && ctx.Err() == nil {
		return agentBlockedError{last.err}
	}
	return ctx.Err()
}

// recordTranslationFailure keeps the raw provider output of a batch that left
// paragraphs failed, so a failure can be attributed after the fact.
func (s *translationService) recordTranslationFailure(documentID string, batch translationBatch, attempts []*translationAttempt, failed []TranslationBlock) {
	span := batch.Paragraphs[0].BlockID + "…" + batch.Paragraphs[len(batch.Paragraphs)-1].BlockID
	log.Printf("translation %s %s: %d/%d paragraphs failed after %d attempt(s): %s", documentID, span, len(failed), len(batch.Paragraphs), len(attempts), failed[0].Error)
	var b strings.Builder
	fmt.Fprintf(&b, "time: %s\nbatch: %s (%d paragraphs)\n", time.Now().UTC().Format(time.RFC3339), span, len(batch.Paragraphs))
	for _, t := range failed {
		fmt.Fprintf(&b, "failed %s: %s\n", t.BlockID, t.Error)
	}
	for i, a := range attempts {
		fmt.Fprintf(&b, "\n=== attempt %d: %d paragraphs requested, %d saved, %d output lines, %d unparsable\n", i+1, a.paragraphs, len(a.committed), a.decoder.lines, a.decoder.malformed)
	}
	// Keep trusted diagnostic metadata before a single untrusted output section.
	// Export removes everything after this marker, including forged delimiters.
	b.WriteString("--- raw output ---\n")
	for i, a := range attempts {
		fmt.Fprintf(&b, "=== raw attempt %d ===\n", i+1)
		output := a.output.String()
		if strings.Contains(output, "⟦NR") {
			b.WriteString("[protected output omitted]")
		} else {
			b.WriteString(output)
		}
		if a.truncated {
			fmt.Fprintf(&b, "\n--- output truncated at %d bytes ---", translationDiagnosticOutput)
		}
		b.WriteString("\n")
	}
	dir := filepath.Join(s.Store.Root, "cache", documentID, "translation-failures")
	// Windows can report the same time for consecutive failures of one block.
	name := time.Now().UTC().Format("20060102T150405.000000000Z") + "-" + translationFileID.ReplaceAllString(batch.Paragraphs[0].BlockID, "_") + "-" + id()[:12] + ".txt"
	if err := os.MkdirAll(dir, 0o700); err != nil {
		log.Printf("cannot record translation failure: %v", err)
		return
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(b.String()), 0o600); err != nil {
		log.Printf("cannot record translation failure: %v", err)
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	// Names start with a UTC timestamp, so directory order is oldest first.
	for i := 0; i < len(entries)-translationFailureLogs; i++ {
		_ = os.Remove(filepath.Join(dir, entries[i].Name()))
	}
}

var translationFileID = regexp.MustCompile(`[^A-Za-z0-9_-]`)

func (s *translationService) settleTranslations(ctx context.Context, p *Processing, m layoutManifest) error {
	options, err := s.retranslationOptions(p)
	if err != nil {
		return err
	}
	doc, err := s.Store.ActiveDocument(p.DocumentID)
	if err != nil {
		return err
	}
	items, err := s.textTranslations(p.DocumentID, m)
	if err == nil {
		for i := range items {
			if items[i].Status == "running" {
				items[i].Status = "pending"
				if err = s.saveTranslation(p.DocumentID, items[i], m); err != nil {
					break
				}
			}
		}
	}
	if err != nil {
		return err
	}
	var terms *glossaryIndex
	var preference *string
	for {
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = s.countTranslationScope(p, items); err != nil {
			return err
		}
		if len(items) > 0 {
			p.Phase = "translating"
			if err = s.Store.updateProcessing(*p, translationProgress); err != nil {
				return err
			}
		}
		batches := translationBatches(m, items, translationBatchCharacters)
		if len(batches) == 0 {
			return nil
		}
		config, waiting, err := s.translationAgentConfig(p, options)
		if err != nil || waiting {
			return err
		}
		if terms == nil {
			preference = config.TranslationPrompt
			terms, err = s.prepareGlossary(ctx, doc, m, config, len(batches), len(p.TranslationBlocks) > 0)
			if err != nil {
				return err
			}
		}
		var progressMu sync.Mutex
		progress := func() {
			progressMu.Lock()
			defer progressMu.Unlock()
			// Each requested paragraph advances progress only after commit.
			// Retries only include missing IDs. Reconcile with the database at
			// the batch boundary instead of decoding every row on each line.
			p.TranslationsDone++
			if err := s.Store.updateProcessing(*p, translationProgress); err != nil {
				log.Printf("cannot save translation progress: %v", err)
			}
		}
		jobs := make(chan translationBatch)
		concurrency := s.textConcurrency()
		failures := make(chan error, concurrency)
		work, cancel := context.WithCancel(ctx)
		var workers sync.WaitGroup
		for i := 0; i < min(concurrency, len(batches)); i++ {
			workers.Add(1)
			go func() {
				defer workers.Done()
				for batch := range jobs {
					if work.Err() != nil {
						return
					}
					var startErr error
					for _, paragraph := range batch.Paragraphs {
						startErr = s.saveTranslation(doc.ID, TranslationBlock{BlockID: paragraph.BlockID, SourceHash: paragraph.SourceHash, Status: "running"}, m)
						if startErr != nil {
							break
						}
					}
					if startErr == nil {
						config := options.apply(s.aiConfig())
						config.TranslationPrompt = preference
						service := s.taskGenerationService(config, taskTranslation)
						startErr = s.translateBatch(work, doc, m, batch, service, progress)
					}
					if startErr != nil {
						failures <- startErr
						cancel()
						return
					}
				}
			}()
		}
	send:
		for _, batch := range batches {
			batch.terms = terms
			select {
			case jobs <- batch:
			case <-work.Done():
				break send
			}
		}
		close(jobs)
		workers.Wait()
		cancel()
		close(failures)
		for failure := range failures {
			if failure != nil {
				return failure
			}
		}
		items, err = s.textTranslations(p.DocumentID, m)
		if err != nil {
			return err
		}
	}
}

// Text batches never reset or count the image conversions: rows are matched by
// block and source hash, so a table's conversion cannot stand in for its caption.
func (s *translationService) textTranslations(documentID string, m layoutManifest) ([]TranslationBlock, error) {
	items, err := s.translations(documentID, m)
	out := []TranslationBlock{}
	for _, t := range items {
		if t.Conversion == "" {
			out = append(out, t)
		}
	}
	return out, err
}

func (s *translationService) refreshTranslationCounts(p *Processing, m layoutManifest) error {
	items, err := s.translations(p.DocumentID, m)
	if err != nil {
		return err
	}
	return s.countTranslationScope(p, items)
}

// Drained subsets can contain failures. Only their committed successes carry forward.
func (s *translationService) countTranslationScope(p *Processing, items []TranslationBlock) error {
	done, total := translationCounts(items)
	if len(p.TranslationBlocks) > 0 {
		scope, err := s.Store.processing(p.DocumentID)
		if err != nil {
			return err
		}
		done += scope.retiredSuccesses
		total = scope.TranslationsTotal
	}
	p.TranslationsDone, p.TranslationsTotal = done, total
	return nil
}

// Idle paragraphs were never requested and do not count toward progress;
// image conversions have their own counters.
func translationCounts(items []TranslationBlock) (done, total int) {
	for _, item := range items {
		if item.Conversion == conversionOCR && item.OCRStatus != "idle" && item.OCRStatus != "complete" {
			total++
			continue
		}
		if item.Conversion != "" || item.Status == "idle" {
			continue
		}
		total++
		if item.Status == "complete" {
			done++
		}
	}
	return done, total
}

func translationAgentReady(c AIConfig) bool {
	return c.ready(c.translationProvider())
}

// translationAgentConfig returns the config translation work should use. When
// no agent can serve it (no available CLI), the stage is saved
// as waiting.
func (s *translationService) translationAgentConfig(p *Processing, options *translationRunOptions) (AIConfig, bool, error) {
	return s.agentConfigOrWait(p, options, translationAgentReady, "text_capability", "请在设置中选择可用的翻译助手")
}

// The final check runs under configMu so a concurrent connection change still
// wakes the saved waiting stage.
func (s *translationService) agentConfigOrWait(p *Processing, options *translationRunOptions, ready func(AIConfig) bool, reason, detail string) (AIConfig, bool, error) {
	config := options.apply(s.aiConfig())
	if ready(config) {
		return config, false, nil
	}
	s.configMu.Lock()
	defer s.configMu.Unlock()
	config = options.apply(s.readAIConfig())
	if ready(config) {
		return config, false, nil
	}
	p.Status = "waiting"
	p.Detail = detail
	if options != nil && !options.Automatic && options.Provider != "" {
		p.Detail = "原助手不可用或已变化，请重新发起翻译"
	}
	p.WaitReason = string(fault.ErrorConfiguration)
	s.diagnosticEvent(slog.LevelWarn, "translation.agent_waiting", "documentId", p.DocumentID, "reasonCode", reason)
	return config, true, s.Store.updateProcessing(*p, translationProgress)
}

// agentBlockedError pauses the queue after a provider call fails.
type agentBlockedError struct{ err error }

func (e agentBlockedError) Error() string { return e.err.Error() }
func (e agentBlockedError) Unwrap() error { return e.err }

// waitForBlockedAgent saves the job as waiting on a provider failure so the
// next connection change, test or membership refresh resumes it. If a wake
// already ran since wakes was read, the user acted meanwhile: the job stays
// runnable and its pending items are retried instead.
func (s *translationService) waitForBlockedAgent(p *Processing, blocked agentBlockedError, wakes uint64) error {
	defer s.Store.processingLocks.lock(p.DocumentID)()
	if s.queue.wakes.Load() != wakes {
		return nil
	}
	p.Status = "waiting"
	p.Detail = "翻译已暂停：" + blocked.Error()
	p.WaitReason = string(fault.KindOf(blocked))
	s.diagnosticEvent(slog.LevelWarn, "translation.agent_blocked", "documentId", p.DocumentID, "errorCode", p.WaitReason)
	if err := s.Store.updateProcessingLocked(*p, translationProgress); err != nil {
		return err
	}
	// A concurrent wake may have scanned the database just before this commit.
	// Once the row is visible, either its scan or this epoch check will requeue it.
	if s.queue.wakes.Load() != wakes {
		return s.Store.updateProcessingLocked(*p, wakeWaiting)
	}
	return nil
}
