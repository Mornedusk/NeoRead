package neoread

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
)

// LibraryResource is issued by a successful library tool, not parsed from model prose.
// IDs are unique within a chat session: the assistant keeps earlier tool results in the
// model context, so a later turn continues the numbering and reuses an ID for
// the same resource instead of restarting at R1.
type LibraryResource struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	DocumentID   string `json:"documentId"`
	Title        string `json:"title"`
	Label        string `json:"label,omitempty"`
	BlockID      string `json:"blockId,omitempty"`
	Page         int    `json:"page,omitempty"`
	AnnotationID string `json:"annotationId,omitempty"`
	ContentHash  string `json:"contentHash,omitempty"`
}

type libraryResourceKey struct {
	kind, document, block, annotation, hash string
	page                                    int
}

func (r LibraryResource) key() libraryResourceKey {
	return libraryResourceKey{r.Kind, r.DocumentID, r.BlockID, r.AnnotationID, r.ContentHash, r.Page}
}

func libraryPassageResource(id, title, block string, unit int, hash string) LibraryResource {
	return LibraryResource{Kind: "passage", DocumentID: id, Title: title, BlockID: block, Page: unit, ContentHash: hash, Label: unitLabel(unit)}
}

func libraryContentHash(text string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(text)))
	return hex.EncodeToString(sum[:])
}

func (c *chatInput) registerLibraryResources(items []LibraryResource) []LibraryResource {
	if len(items) == 0 {
		return nil
	}
	c.toolMu.Lock()
	defer c.toolMu.Unlock()
	if c.libraryResources == nil {
		c.libraryResources = make(map[libraryResourceKey]LibraryResource)
		// Saved answers first, then the tools of a resumed run.
		for _, tools := range append(sessionToolLists(c.History), c.Tools) {
			for _, tool := range tools {
				for _, resource := range tool.Resources {
					c.libraryResources[resource.key()] = resource
					n, _ := strconv.Atoi(strings.TrimPrefix(resource.ID, "R"))
					c.libraryResourceSeq = max(c.libraryResourceSeq, n)
				}
			}
		}
	}
	resources := make([]LibraryResource, 0, len(items))
	seen := make(map[libraryResourceKey]struct{}, len(items))
	for _, resource := range items {
		if resource.Kind == "passage" && resource.BlockID == "" || resource.Kind == "annotation" && resource.AnnotationID == "" {
			continue
		}
		key := resource.key()
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		if existing, ok := c.libraryResources[key]; ok {
			resources = append(resources, existing)
			continue
		}
		c.libraryResourceSeq++
		resource.ID = "R" + strconv.Itoa(c.libraryResourceSeq)
		c.libraryResources[key] = resource
		resources = append(resources, resource)
	}
	return resources
}

func sessionToolLists(history []Message) [][]ToolActivity {
	lists := make([][]ToolActivity, 0, len(history)+1)
	for _, message := range history {
		if len(message.Tools) > 0 {
			lists = append(lists, message.Tools)
		}
	}
	return lists
}

func (s *libraryService) resolveLibraryPassage(w http.ResponseWriter, r *http.Request) {
	var in struct {
		BlockID     string `json:"blockId"`
		Page        int    `json:"page,omitempty"`
		ContentHash string `json:"contentHash"`
	}
	if !decode(w, r, &in) {
		return
	}
	if strings.TrimSpace(in.BlockID) == "" || len(in.ContentHash) != 64 ||
		in.Page < 1 {
		fail(w, http.StatusBadRequest, "文献库引用的位置无效")
		return
	}
	doc, err := s.Store.Document(r.PathValue("id"))
	if err != nil || doc.DeletedAt != "" {
		fail(w, http.StatusNotFound, "文献库文档已不存在")
		return
	}
	if doc.Type == "pdf" && in.Page > 0 {
		if layout, err := s.readLayout(doc.ID); err == nil {
			for _, block := range layout.Blocks {
				if block.ID != in.BlockID || block.Page != in.Page || isPDFPageDecoration(block) {
					continue
				}
				if libraryContentHash(libraryPDFText(block)) == in.ContentHash {
					respond(w, http.StatusOK, map[string]any{"type": "pdf", "page": block.Page, "rects": []pdfPageBounds{block.Bounds}})
					return
				}
			}
		}
	}
	fail(w, http.StatusConflict, "原文位置已失效，可打开文档查看")
}

// Extend the existing object rather than nesting it, so tool consumers can keep
// reading items/blocks exactly as before. Library navigation results are objects.
func addLibraryResources(raw json.RawMessage, resources []LibraryResource) json.RawMessage {
	if len(resources) == 0 {
		return raw
	}
	encoded, _ := json.Marshal(resources)
	raw = append(raw[:len(raw)-1], `,"resources":`...)
	raw = append(raw, encoded...)
	return append(raw, '}')
}
