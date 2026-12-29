package neoread

import (
	"slices"
	"strings"
)

// Materialize OCR only for the requested scope. Index positions refer to the
// immutable disk snapshot, never to the filtered slice.
func (s *documentAccess) readTranslationBlocks(id string, ids []string) (layoutManifest, error) {
	if len(ids) == 0 {
		return s.readLayout(id)
	}
	layout, err := s.indexedLayout(id)
	if err != nil {
		return layoutManifest{}, err
	}
	m := layout.selectIDs(ids)
	return m, s.applyOCR(id, m.Blocks)
}

func (m indexedLayout) selectIDs(ids []string) layoutManifest {
	positions := make([]int, 0, len(ids))
	for _, id := range ids {
		if i, ok := m.index().byID[id]; ok {
			positions = append(positions, i)
		}
	}
	out := m.subset(positions)
	out.partialBlocks = len(out.Blocks) != len(m.Blocks)
	return out
}
func (m indexedLayout) selectPages(span PageRange) layoutManifest {
	var positions []int
	for page, indices := range m.index().byPage {
		if page >= span.From && page <= span.To {
			positions = append(positions, indices...)
		}
	}
	return m.subset(positions)
}
func (m indexedLayout) subset(positions []int) layoutManifest {
	slices.Sort(positions)
	out := m.layoutManifest
	out.Blocks = make([]PDFBlock, 0, len(positions))
	for _, i := range slices.Compact(positions) {
		out.Blocks = append(out.Blocks, m.Blocks[i])
	}
	return out
}

func (b PDFBlock) translationParagraph() translationParagraph {
	source := translationSource(b)
	if source == "" {
		return translationParagraph{}
	}
	kind := "prose"
	switch {
	case b.tocEntry() != nil:
		kind = "toc"
	case b.Label == "code":
		kind = "code"
	case isImageAsset(b) || strings.HasSuffix(b.Label, "caption"):
		kind = "caption"
	case strings.HasSuffix(b.Label, "title"):
		kind = "title"
	case strings.Contains(b.Label, "footnote"):
		kind = "footnote"
	}
	return translationParagraph{BlockID: b.ID, Kind: kind, SourceHash: translationHash(source), Source: source}
}

func (m layoutManifest) translationParagraphs() []translationParagraph {
	out := []translationParagraph{}
	for _, b := range m.Blocks {
		if p := b.translationParagraph(); p.Source != "" {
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
		// A fresh OCR job determines its text key at completion.
		item, ok := conversionItem(b)
		if needsTranslation(b) && (item.Conversion != conversionOCR || b.ocrText != "") {
			out = append(out, newTranslation(b))
		}
		if ok {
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
		text := b.translationProse()
		if b.Label == "paragraph_title" || strings.EqualFold(text, "abstract") || text == "摘要" {
			break
		}
		if text != "" && !isImageAsset(b) && !isPDFPageDecoration(b) {
			out = append(out, text)
		}
	}
	return out
}

func (b PDFBlock) translationProse() string {
	if entry := b.tocEntry(); entry != nil {
		return entry.Title
	}
	return b.prose()
}
