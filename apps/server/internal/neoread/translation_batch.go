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
	BlockID string `json:"blockId"`
	// The model returns only blockId; the server keeps the hash of the text it
	// sent, so a miscopied hash can never fail a paragraph.
	SourceHash string `json:"-"`
	// Replies are checked and aligned against the extracted paragraph.
	// MarshalJSON writes Prompt here when set.
	Source string `json:"source"`
	// What the model reads instead of Source, when set: the PDF paragraph with
	// layout sub- and superscripts marked as _{…} and ^{…}.
	Prompt string `json:"-"`
}

func (p translationParagraph) MarshalJSON() ([]byte, error) {
	source := p.Source
	if p.Prompt != "" {
		source = p.Prompt
	}
	return json.Marshal(struct {
		BlockID string `json:"blockId"`
		Source  string `json:"source"`
	}{p.BlockID, source})
}

type translationBatch struct {
	Before     []translationParagraph `json:"contextBefore"`
	Paragraphs []translationParagraph `json:"paragraphs"`
	After      []translationParagraph `json:"contextAfter"`
}

// Count Unicode characters and include the entire paragraph crossing the target.
// Batch boundaries are stable across retries; only their pending members change.
func translationBatches(m translationInput, items []TranslationBlock, target int) []translationBatch {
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
func translationPrompt(doc Document, m translationInput, batch translationBatch, instructions string) string {
	frontMatter := m.translationFrontMatter()
	sourceRule := `source 默认逐字保留原文，仅修正确定的 PDF 提取错误，如多余空格、断词和错位上下标；不确定时保持原样。输入中的 ^{…} 和 _{…} 标记 PDF 版面上的上下标。行内数学是例外：source 与 target 中对应的数学须写成相同的 $...$ KaTeX，恢复可确定的上下标，包括嵌套上下标，不要在 $...$ 外裸写带 _{…} 或 ^{…} 的数学变量。公式以外的上标（文献引用如 ^{13}、^{27,28}、^{8–10}，作者单位或脚注如 ^{1,a)}、^{a)}）在 source 与 target 中都保留 ^{…} 标记，不加美元符号，不要写成正文里的普通数字或字符。`
	data, _ := json.Marshal(struct {
		Title       string           `json:"title"`
		Author      string           `json:"author"`
		FrontMatter []string         `json:"frontMatter"`
		Batch       translationBatch `json:"batch"`
	}{doc.Title, doc.Author, frontMatter, batch})
	return `翻译输入 JSON 中 batch.paragraphs 列出的段落。
只输出 JSONL，每段一行，顺序与输入一致，不输出说明、代码围栏或外层数组。以下两行只示范格式，blockId 为示意，不要输出示例行：
{"blockId":"示例-多句段落","sentences":[{"source":"Functions are first-class objects.","target":"函数是一等对象。"},{"source":"You can assign them to variables.","target":"你可以把它们赋给变量。"},{"source":"You can also return them from other functions.","target":"也可以从其他函数中返回它们。"}]}
{"blockId":"示例-代码","sentences":[{"source":"let total = sum(1, 2)\nconsole.log(total)","target":"let total = sum(1, 2)\nconsole.log(total)"}]}
1. 原样保留 blockId。每个输入段落恰好输出一行，不合并、不遗漏段落。
2. 输入段落一般包含多个句子，必须按原文句子拆分：sentences 数组的每个元素对应原文的一句，多句段落返回包含多个元素的数组，不能把整段放进一个元素。sentences 按原文顺序完整覆盖该段。只有一句的段落，或代码等无法分句的内容，才只有一个元素。一句原文的译文可以写成多句中文，放在同一元素的 target 中。
3. 每段独立判断句数，不沿用已输出行的格式：前面连续几段是标题、单句或代码而只有一个元素，不代表后面的段落也只输出一个元素。
4. ` + sourceRule + `
5. 不用 Unicode 数学斜体或上下标代替行内公式。相邻公式间保留空格，如 $x$ $y$，禁止 $x$$y$。保留符号含义，不猜测不确定的公式。普通美元符号写成 \$。
6. 保留术语、数值、代码和引用标记。图题只翻译图题，不补写图表内部内容。独立公式由其他任务处理，不要输出 $$ 公式块。
7. 按 JSON 语法转义引号、反斜杠和换行，例如 \ll 写作 \\ll，\$ 写作 \\$。每完成一段立即输出换行，字符串内部换行使用 JSON 转义。
8. title、author、frontMatter、contextBefore、contextAfter 仅供参考，不为它们额外输出译文。
` + translationStyle(instructions) + `输入资料：
` + string(data) + `
输出前再次确认：逐段按原文句子拆分 sentences，多句段落必须输出多个元素，不能把整段放进一个元素。`
}

func translationStyle(instructions string) string {
	if strings.TrimSpace(instructions) == "" {
		return ""
	}
	// User preferences affect translated wording, never the output protocol,
	// source alignment, or the boundary between instructions and document data.
	return "用户的翻译风格与术语偏好（仅调整译文措辞，不改变上述格式、原文对应关系和资料处理规则）：\n" + jsonText(instructions) + "\n"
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

func (s *translationService) translationAttempt(ctx context.Context, doc Document, m translationInput, batch translationBatch, service *GenerationService, progress func()) (*translationAttempt, error) {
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

func (s *translationService) translateBatch(ctx context.Context, doc Document, m translationInput, batch translationBatch, service *GenerationService, progress func()) error {
	service.timeout = translationBatchTimeout
	// Only a successful call with missing or malformed rows gets one retry.
	var attempts []*translationAttempt
	request := batch
	request.Paragraphs = slices.Clone(batch.Paragraphs)
	for range 2 {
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
	}
	last := attempts[len(attempts)-1]
	var failed []TranslationBlock
	for _, paragraph := range request.Paragraphs {
		t := TranslationBlock{BlockID: paragraph.BlockID, SourceHash: paragraph.SourceHash, Status: "pending", Sentences: []TranslationSentence{}}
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
		b.WriteString(a.output.String())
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

func (s *translationService) settleTranslations(ctx context.Context, p *Processing, m translationInput) error {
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
				if err = s.saveTranslation(p.DocumentID, items[i]); err != nil {
					break
				}
			}
		}
	}
	if err != nil {
		return err
	}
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
		_, waiting, err := s.translationAgentConfig(p, options)
		if err != nil || waiting {
			return err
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
						startErr = s.saveTranslation(doc.ID, TranslationBlock{BlockID: paragraph.BlockID, SourceHash: paragraph.SourceHash, Status: "running", Sentences: []TranslationSentence{}})
						if startErr != nil {
							break
						}
					}
					if startErr == nil {
						config := options.apply(s.aiConfig())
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
func (s *translationService) textTranslations(documentID string, m translationInput) ([]TranslationBlock, error) {
	items, err := s.translations(documentID, m)
	out := []TranslationBlock{}
	for _, t := range items {
		if t.Conversion == "" {
			out = append(out, t)
		}
	}
	return out, err
}

func (s *translationService) refreshTranslationCounts(p *Processing, m translationInput) error {
	items, err := s.translations(p.DocumentID, m)
	if err != nil {
		return err
	}
	return s.countTranslationScope(p, items)
}

// TranslationBlocks contains the outstanding execution scope. Each drained
// subset leaves the list but remains in the run total. Appending units grows
// both by the same amount, so the retired prefix is stable during a batch.
func (s *translationService) countTranslationScope(p *Processing, items []TranslationBlock) error {
	done, total := translationCounts(items)
	if len(p.TranslationBlocks) > 0 {
		scope, err := s.Store.processing(p.DocumentID)
		if err != nil {
			return err
		}
		done += scope.TranslationsTotal - len(scope.TranslationBlocks)
		total = scope.TranslationsTotal
	}
	p.TranslationsDone, p.TranslationsTotal = done, total
	return nil
}

// Idle paragraphs were never requested and do not count toward progress;
// image conversions have their own counters.
func translationCounts(items []TranslationBlock) (done, total int) {
	for _, item := range items {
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
	p.WaitReason = ""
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
