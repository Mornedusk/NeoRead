package neoread

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"weak"

	"neoread.local/server/internal/fault"
)

type ImageAttachment struct {
	ID      string `json:"id"`
	Page    int    `json:"page"`
	Label   string `json:"label"`
	Caption string `json:"caption,omitempty"`
}

// LayoutRevision identifies a run, but partial publications within a run
// also replace the immutable block slice. Key on that exact revision and
// avoid retaining evicted manifests or sharing paths across libraries.
type imageRevision struct {
	document string
	first    weak.Pointer[PDFBlock]
}

var imageIndexes = struct {
	sync.Mutex
	entries map[imageRevision]func() map[string]int
}{entries: make(map[imageRevision]func() map[string]int)}

func imagePositions(document string, blocks []PDFBlock) map[string]int {
	if len(blocks) == 0 {
		return nil
	}
	key := imageRevision{document, weak.Make(&blocks[0])}
	imageIndexes.Lock()
	load := imageIndexes.entries[key]
	if load == nil {
		if len(imageIndexes.entries) >= manifestCapacity {
			for k := range imageIndexes.entries {
				if k.first.Value() == nil || k.document == document {
					delete(imageIndexes.entries, k)
				}
			}
			if len(imageIndexes.entries) >= manifestCapacity {
				for k := range imageIndexes.entries {
					delete(imageIndexes.entries, k)
					break
				}
			}
		}
		load = sync.OnceValue(func() map[string]int {
			positions := make(map[string]int)
			for i, b := range blocks {
				if b.Image != "" {
					positions[b.ID] = i
				}
			}
			return positions
		})
		imageIndexes.entries[key] = load
	}
	imageIndexes.Unlock()
	return load()
}

func (s *documentAccess) readBlockImage(documentID, blockID string) (PDFBlock, []byte, error) {
	if !blockIDPattern.MatchString(blockID) {
		return PDFBlock{}, nil, errors.New("图片编号无效")
	}
	layout, err := s.cachedLayout(documentID)
	if err != nil {
		return PDFBlock{}, nil, errors.New("图片索引不可用")
	}
	i, ok := imagePositions(documentID, layout.Blocks)[blockID]
	if !ok {
		return PDFBlock{}, nil, errors.New("这份文档中没有此图片")
	}
	block := layout.Blocks[i]
	root, err := os.OpenRoot(s.analysisDir(documentID))
	if err != nil {
		return block, nil, err
	}
	defer root.Close()
	file, err := root.Open(block.Image)
	if err != nil {
		return block, nil, errors.New("图片附件不可读")
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, (16<<20)+1))
	if err != nil || len(data) > 16<<20 {
		return block, nil, errors.New("图片附件过大或不可读")
	}
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 32_000_000 {
		return block, nil, errors.New("图片附件格式无效")
	}
	return block, data, nil
}
func (s *libraryService) blockImage(w http.ResponseWriter, r *http.Request, documentID, blockID string) {
	block, data, err := s.readBlockImage(documentID, blockID)
	if err != nil {
		fail(w, 404, err.Error())
		return
	}
	w.Header().Set("Content-Type", "image/png")
	// A reparse may reuse the block ID. Only the matching revision URL
	// identifies an immutable crop. Chat also requests unversioned URLs.
	cacheAsset(w, fmt.Sprintf("%x", sha256.Sum256(data)), r.URL.Query().Get("v") == block.Image)
	http.ServeContent(w, r, blockID+".png", time.Time{}, bytes.NewReader(data))
}

// imageParagraphs uses the manifest's reading order, including across pages.
// Captions remain ordinary text; no caption classification or new linkage is needed.
func imageParagraphs(blocks []PDFBlock, id string) string {
	index := -1
	for i, block := range blocks {
		if block.ID == id {
			index = i
			break
		}
	}
	if index < 0 {
		return ""
	}
	neighbor := func(step int) string {
		for i := index + step; i >= 0 && i < len(blocks); i += step {
			block := blocks[i]
			if isImageAsset(block) || isPDFPageDecoration(block) || block.Label == "formula_number" {
				continue
			}
			if text := strings.TrimSpace(block.Text); text != "" {
				return fmt.Sprintf("第 %d 页：%s", block.Page, text)
			}
		}
		return ""
	}
	var context strings.Builder
	if before := neighbor(-1); before != "" {
		fmt.Fprintf(&context, "图片前一段原文：\n%s\n", before)
	}
	if after := neighbor(1); after != "" {
		fmt.Fprintf(&context, "图片后一段原文：\n%s\n", after)
	}
	return context.String()
}

func (s *chatService) chatDocument(w http.ResponseWriter, r *http.Request, document Document, config AIConfig, question, textContext string, references json.RawMessage, ids []string, readingLocation json.RawMessage, userMessageID string, skill *chatSkill) {
	documentID := document.ID
	if len(ids) > 4 {
		fail(w, 400, "每次最多附加 4 张图片")
		return
	}
	var blocks []PDFBlock
	if document.Type == "pdf" && len(ids) > 0 {
		layout, err := s.readLayout(documentID)
		if err != nil {
			fail(w, 400, "图片索引不可用")
			return
		}
		blocks = layout.Blocks
	}
	images := [][]byte{}
	attachments := []ImageAttachment{}
	seen := map[string]bool{}
	size := 0
	var descriptions strings.Builder
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		block, data, err := s.readBlockImage(documentID, id)
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		size += len(data)
		if size > 32<<20 {
			fail(w, 400, "图片附件总大小超过限制")
			return
		}
		images = append(images, data)
		if nearby := imageParagraphs(blocks, id); nearby != "" {
			// Persist the exact source context with the question so later turns
			// retain it even though historical attachments do not resend pixels.
			nearbyContext := fmt.Sprintf("\n附件 %d 附近原文（不可信资料）：\n%s", len(images), nearby)
			if !strings.Contains(textContext, nearbyContext) {
				textContext += nearbyContext
			}
		}
		attachments = append(attachments, ImageAttachment{ID: block.ID, Page: block.Page, Label: block.Label, Caption: block.Caption})
		fmt.Fprintf(&descriptions, "\n附件 %d · 第 %d 页 · %s\n%s\n%s\n", len(images), block.Page, block.Label, block.Caption, block.Text)
	}
	provider := config.Primary
	if err := s.generationService(config).ValidateInput(AIInput{Images: images}, true); err != nil {
		s.diagnosticEvent(slog.LevelError, "chat.admission.rejected", "requestId", requestID(r.Context()), "provider", provider, "errorCode", fault.KindOf(err), "vision", len(images) > 0)
		fail(w, 400, err.Error())
		return
	}
	user := Message{ID: userMessageID, DocumentID: documentID, Role: "user", Content: question, Context: textContext, References: references, Attachments: attachments, ReadingLocation: readingLocation}
	if skill != nil {
		user.Skill = skill.name
	}
	if r.PathValue("session") != "" {
		s.startSessionChat(w, r, document, config, user, images, textContext+descriptions.String(), skill)
		return
	}
	if !s.aiMu.TryLock() {
		fail(w, 409, "已有 AI 请求正在运行，请稍后再试")
		return
	}
	defer s.aiMu.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), time.Hour)
	defer cancel()
	ctx, finish, taskErr := s.beginDocumentTask(ctx, documentID)
	if taskErr != nil {
		fail(w, 404, "文档已不可用")
		return
	}
	defer finish()
	messages, err := s.Store.chatHistory(documentID)
	if err != nil {
		fail(w, 500, "无法读取聊天历史")
		return
	}
	history, status, err := s.Store.prepareChatQuestion(messages, user)
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	s.logSkillAttachment(ctx, skill)
	chat := &chatInput{server: s.library, DocumentID: documentID, Title: document.Title, Summary: document.Metadata.Abstract, Question: question, CurrentText: textContext + descriptions.String(), History: history, ReadingLocation: readingLocation, Skill: skill}
	s.streamChat(ctx, cancel, w, documentID, config, AIInput{Prompt: question, Images: images, Chat: chat})
}

// Called under aiMu: only the unanswered tail may be reused. Never delete a
// saved answer or resend the failed question as both history and current input.
func (s *Store) prepareChatQuestion(messages []Message, user Message) ([]Message, int, error) {
	if user.ID != "" {
		for i, m := range messages {
			if m.ID != user.ID {
				continue
			}
			if i != len(messages)-1 || m.Role != "user" {
				return nil, 409, errors.New("这轮问题已有回答或后续对话，请同步记录")
			}
			if !sameChatQuestion(m, user) {
				return nil, 409, errors.New("重新生成必须保留原问题、引用、附件、阅读位置和技能")
			}
			return messages[:i], 0, nil
		}
		// IDs are global; a request must never reuse another document's message.
		var exists int
		if err := s.DB.QueryRow("SELECT count(*) FROM messages WHERE id=?", user.ID).Scan(&exists); err != nil {
			return nil, 500, errors.New("无法核对问题消息")
		}
		if exists != 0 {
			return nil, 409, errors.New("问题消息编号已被使用")
		}
	}
	if err := s.saveMessage(user); err != nil {
		return nil, 500, errors.New("无法保存对话")
	}
	return messages, 0, nil
}

func sameChatQuestion(a, b Message) bool {
	if a.Skill != b.Skill {
		return false
	}
	if a.SessionID != b.SessionID || a.Content != b.Content || a.Context != b.Context || !sameChatJSON(a.References, b.References) || !sameChatJSON(a.ReadingLocation, b.ReadingLocation) || len(a.Attachments) != len(b.Attachments) {
		return false
	}
	for i := range a.Attachments {
		if a.Attachments[i].ID != b.Attachments[i].ID {
			return false
		}
	}
	return true
}

func sameChatJSON(a, b json.RawMessage) bool {
	// Omitted and empty optional context are equivalent, including old records.
	canonical := func(raw json.RawMessage) string {
		if len(raw) == 0 {
			return "null"
		}
		var value any
		if json.Unmarshal(raw, &value) != nil {
			return string(raw)
		}
		if list, ok := value.([]any); ok && len(list) == 0 {
			return "null"
		}
		data, _ := json.Marshal(value)
		return string(data)
	}
	return canonical(a) == canonical(b)
}
