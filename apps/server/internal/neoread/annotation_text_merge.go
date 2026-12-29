package neoread

import (
	"encoding/json"
	"strings"
)

// textMarkPart records a range in a specific snapshot, in JavaScript UTF-16
// offsets. Unknown fields are retained when the range is updated.
type textMarkPart struct {
	BlockID      string                     `json:"blockId"`
	Start        *int                       `json:"start"`
	End          *int                       `json:"end"`
	Text         string                     `json:"text"`
	Source       string                     `json:"source"`
	TargetText   string                     `json:"targetText"`
	RenderedText string                     `json:"renderedText"`
	SourceHash   string                     `json:"sourceHash"`
	Quote        string                     `json:"quote"`
	WholeBlock   bool                       `json:"wholeBlock"`
	Unresolved   bool                       `json:"unresolved"`
	Raw          map[string]json.RawMessage `json:"-"`
}

func textMarkParts(raw json.RawMessage) ([]textMarkPart, bool, map[string]json.RawMessage) {
	var location map[string]json.RawMessage
	if json.Unmarshal(raw, &location) != nil {
		return nil, false, nil
	}
	var kind string
	json.Unmarshal(location["type"], &kind)
	if kind != "pdf" {
		return nil, false, nil
	}
	translated := len(location["translation"]) > 0 && string(location["translation"]) != "null"
	// A mixed selection has two independent range sets. Merging only the
	// translation ranges would discard or misrepresent the source selection.
	if translated && len(location["sourceAnchors"]) > 0 && string(location["sourceAnchors"]) != "null" {
		return nil, false, nil
	}
	var values []json.RawMessage
	if translated {
		var mark map[string]json.RawMessage
		if json.Unmarshal(location["translation"], &mark) != nil {
			return nil, false, nil
		}
		if json.Unmarshal(mark["ranges"], &values) != nil || len(values) == 0 {
			return nil, false, nil
		}
	} else if json.Unmarshal(location["sourceAnchors"], &values) != nil || len(values) == 0 {
		return nil, false, nil
	}
	parts := make([]textMarkPart, 0, len(values))
	seen := map[string]bool{}
	for _, value := range values {
		var p textMarkPart
		if json.Unmarshal(value, &p) != nil || json.Unmarshal(value, &p.Raw) != nil || p.BlockID == "" || seen[p.BlockID] || p.Unresolved {
			return nil, false, nil
		}
		seen[p.BlockID] = true
		if translated && (p.SourceHash == "" || p.TargetText == "" || p.Quote == "") {
			return nil, false, nil
		}
		if !translated && (p.Text == "" || p.Source == "") {
			return nil, false, nil
		}
		snapshot, value := p.Text, p.Source
		if translated {
			snapshot, value = p.TargetText, p.Quote
			if p.RenderedText != "" {
				snapshot = p.RenderedText
			}
		}
		if p.WholeBlock {
			if p.Start != nil || p.End != nil {
				return nil, false, nil
			}
			if translated {
				snapshot = projectTarget(p.TargetText).visible
			}
			if strings.TrimSpace(value) != strings.TrimSpace(snapshot) && (!translated || strings.TrimSpace(value) != strings.TrimSpace(p.TargetText)) {
				return nil, false, nil
			}
			// Internal extent only. Raw remains endpoint-free.
			p.Start, p.End = new(0), new(utf16Length(snapshot))
		} else {
			if p.Start == nil || p.End == nil {
				return nil, false, nil
			}
			selected, ok := textMarkSlice(snapshot, *p.Start, *p.End)
			if !ok || strings.TrimSpace(selected) != strings.TrimSpace(value) {
				return nil, false, nil
			}
		}
		parts = append(parts, p)
	}
	return parts, translated, location
}

func putTextField(p *textMarkPart, name string, value any) { p.Raw[name], _ = json.Marshal(value) }

// mergeTextParts only combines ranges whose paragraph snapshots agree and
// actually overlap. Ambiguous old or recovered ranges stay separate.
func mergeTextParts(left, right []textMarkPart, translated bool) ([]textMarkPart, int, bool) {
	shift, found, overlaps := 0, false, false
	for i, a := range left {
		for j, b := range right {
			if a.BlockID != b.BlockID {
				continue
			}
			if found && shift != i-j {
				return nil, 0, false
			}
			shift, found = i-j, true
			if translated {
				if a.SourceHash != b.SourceHash || a.TargetText != b.TargetText || !a.WholeBlock && !b.WholeBlock && a.RenderedText != b.RenderedText {
					return nil, 0, false
				}
			} else if a.Text != b.Text || a.SourceHash != b.SourceHash {
				return nil, 0, false
			}
			if a.WholeBlock || b.WholeBlock || *a.Start < *b.End && *b.Start < *a.End {
				overlaps = true
			}
		}
	}
	if !found || !overlaps {
		return nil, 0, false
	}
	first, last := min(0, shift), max(len(left), shift+len(right))
	result := make([]textMarkPart, 0, last-first)
	for i := first; i < last; i++ {
		li, ri := i, i-shift
		if li < 0 || li >= len(left) {
			result = append(result, right[ri])
			continue
		}
		if ri < 0 || ri >= len(right) {
			result = append(result, left[li])
			continue
		}
		a, b := left[li], right[ri]
		if a.BlockID != b.BlockID {
			return nil, 0, false
		}
		if a.WholeBlock || b.WholeBlock {
			if b.WholeBlock {
				a = b
			}
			result = append(result, a)
			continue
		}
		if *a.Start >= *b.End || *b.Start >= *a.End {
			return nil, 0, false
		}
		start, end := min(*a.Start, *b.Start), max(*a.End, *b.End)
		snapshot, field := a.Text, "source"
		if translated {
			snapshot, field = a.TargetText, "quote"
			if a.RenderedText != "" {
				snapshot = a.RenderedText
			}
		}
		value, _ := textMarkSlice(snapshot, start, end)
		putTextField(&a, "start", start)
		putTextField(&a, "end", end)
		putTextField(&a, field, strings.TrimSpace(value))
		a.Start, a.End = &start, &end
		result = append(result, a)
	}
	return result, shift, true
}

func mergeReflowTextMark(a, b Annotation) (Annotation, bool) {
	left, lt, location := textMarkParts(a.Location)
	right, rt, _ := textMarkParts(b.Location)
	if len(left) == 0 || len(right) == 0 || lt != rt {
		return a, false
	}
	parts, shift, ok := mergeTextParts(left, right, lt)
	if !ok {
		return a, false
	}
	if shift < 0 || shift == 0 && *right[0].Start < *left[0].Start {
		location = nil
		json.Unmarshal(b.Location, &location)
	}
	field, sep := "source", " "
	if lt {
		field, sep = "quote", "\n\n"
	}
	values := make([]string, len(parts))
	for i, part := range parts {
		json.Unmarshal(part.Raw[field], &values[i])
	}
	quote := strings.Join(values, sep)
	rawParts := make([]map[string]json.RawMessage, len(parts))
	for i := range parts {
		rawParts[i] = parts[i].Raw
	}
	if lt {
		location["translation"], _ = json.Marshal(map[string]any{"ranges": rawParts})
	} else {
		location["sourceAnchors"], _ = json.Marshal(rawParts)
		location["quote"], _ = json.Marshal(quote)
	}
	a.Location, _ = json.Marshal(location)
	a.Quote = quote
	if b.Note != "" && b.Note != a.Note {
		a.Note = strings.TrimSpace(a.Note + "\n\n" + b.Note)
	}
	return a, true
}
