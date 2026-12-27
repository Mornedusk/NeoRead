package neoread

import (
	"strings"
)

func selectTranslationBlocks(m layoutManifest, ids []string) layoutManifest {
	selected := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		selected[id] = struct{}{}
	}
	blocks := make([]PDFBlock, 0, len(ids))
	for _, block := range m.Blocks {
		if _, ok := selected[block.ID]; ok {
			blocks = append(blocks, block)
		}
	}
	m.Blocks = blocks
	return m
}

// Translation operates on ordered text independently of page geometry.
type translationInput interface {
	translationParagraphs() []translationParagraph
	translationFrontMatter() []string
	// Pending records for every translatable unit, including non-text work.
	translationItems() []TranslationBlock
}

func (m layoutManifest) translationParagraphs() []translationParagraph {
	out := []translationParagraph{}
	for _, b := range m.Blocks {
		if source := translationSource(b); source != "" {
			p := translationParagraph{BlockID: b.ID, SourceHash: translationHash(source), Source: source}
			// Captions are translated from Caption; mathText belongs to Text.
			if source == strings.TrimSpace(b.Text) {
				p.Prompt = strings.TrimSpace(b.MathText)
			}
			out = append(out, p)
		}
	}
	return out
}

// translationItems lists every work unit, text rows and image conversions:
// one block can own both, keyed apart by source hash.
func (m layoutManifest) translationItems() []TranslationBlock {
	out := []TranslationBlock{}
	for _, b := range m.Blocks {
		if needsTranslation(b) {
			out = append(out, newTranslation(b))
		}
		if item, ok := conversionItem(b); ok {
			out = append(out, item)
		}
	}
	return out
}

// textItems lists only the rows the text queue translates.
func (m layoutManifest) textItems() []TranslationBlock {
	out := []TranslationBlock{}
	for _, b := range m.Blocks {
		if needsTranslation(b) {
			out = append(out, newTranslation(b))
		}
	}
	return out
}

// Keep verbatim title-page evidence when PDF author metadata is missing.
func (m layoutManifest) translationFrontMatter() []string {
	out := []string{}
	for _, b := range m.Blocks {
		if b.Page != 1 {
			break
		}
		text := strings.TrimSpace(b.Text)
		if b.Label == "paragraph_title" || strings.EqualFold(text, "abstract") || text == "摘要" {
			break
		}
		if text != "" && !isImageAsset(b) && !isPDFPageDecoration(b) {
			out = append(out, text)
		}
	}
	return out
}
