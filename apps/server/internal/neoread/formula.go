package neoread

import (
	"strings"

	"neoread.local/server/internal/vision"
)

func isFormula(b PDFBlock) bool { return b.Label == "display_formula" || b.Label == "inline_formula" }
func isImageAsset(b PDFBlock) bool {
	switch b.Label {
	case "header_image", "footer_image", "algorithm", "table", "chart", "image", "display_formula", "inline_formula":
		return true
	}
	return false
}

// A separately detected label remains in the export unless the same
// equation already contains it. Never suppress numbers from another row.
func exportedEquationNumber(number PDFBlock, blocks []PDFBlock, translations map[string]TranslationBlock) bool {
	n := number.Bounds
	label := strings.TrimSpace(number.Text)
	if !vision.ValidFormulaNumber(label) {
		return false
	}
	for _, b := range blocks {
		if b.Label != "display_formula" {
			continue
		}
		f := b.Bounds
		gap := n.X - f.X - f.Width
		overlap := min(f.Y+f.Height, n.Y+n.Height) - max(f.Y, n.Y)
		if gap < -0.01 || gap > 0.25 || overlap <= 0 || overlap < 0.4*min(f.Height, n.Height) {
			continue
		}
		tr := translations[b.ID]
		if tr.Status == "complete" && strings.Contains(tr.FormulaMarkdown, `\tag*{`+label+"}") {
			return true
		}
	}
	return false
}
