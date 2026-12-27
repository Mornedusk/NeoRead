package neoread

// TableConversion is the composed reader view of a separate image row.
type TableConversion struct {
	// Source identifies the table image the conversion belongs to.
	Source string `json:"source"`
	Status string `json:"status,omitempty"`
	Error  string `json:"error,omitempty"`
	// Markdown is set only for a completed conversion.
	Markdown string `json:"markdown,omitempty"`
}

func isTable(b PDFBlock) bool { return b.Label == "table" && b.Image != "" }
