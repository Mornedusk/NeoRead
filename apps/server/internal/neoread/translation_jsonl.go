package neoread

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const maxTranslationLineBytes = 1 << 20

var errTranslationLineLimit = errors.New("译文单行超过大小限制")
var errTranslationSource = errors.New("原文句子未完整对应，请重试此段")

type translationIssue struct{ code, message string }

// Framing and validation know only the requested paragraphs and received IDs.
// A valid row may still await provider confirmation or fail to be persisted.
type translationJSONL struct {
	buffer strings.Builder
	// lines counts non-empty output lines; malformed ones no paragraph could claim.
	lines          int
	malformed      int
	firstMalformed string
	expected       map[string]translationParagraph
	received       map[string]bool
	invalid        map[string]translationIssue
}

var translationRowID = regexp.MustCompile(`"blockId"\s*:\s*"([^"\\]+)"`)

func repairInvalidJSONEscapes(line string) (string, bool) {
	var repaired strings.Builder
	repaired.Grow(len(line))
	inString, changed := false, false
	isHex := func(c byte) bool {
		return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
	}
	for i := 0; i < len(line); {
		c := line[i]
		if c == '"' {
			inString = !inString
			repaired.WriteByte(c)
			i++
			continue
		}
		if inString && c == '\\' && i+1 < len(line) {
			next := line[i+1]
			if strings.ContainsRune(`"\/bfnrt`, rune(next)) {
				repaired.WriteString(line[i : i+2])
				i += 2
				continue
			}
			if next == 'u' && i+5 < len(line) && isHex(line[i+2]) && isHex(line[i+3]) && isHex(line[i+4]) && isHex(line[i+5]) {
				repaired.WriteString(line[i : i+6])
				i += 6
				continue
			}
			repaired.WriteString(`\\`)
			changed = true
			i++
			continue
		}
		repaired.WriteByte(c)
		i++
	}
	if !changed {
		return line, false
	}
	return repaired.String(), true
}

func newTranslationJSONL(batch translationBatch) *translationJSONL {
	d := &translationJSONL{expected: map[string]translationParagraph{}, received: map[string]bool{}, invalid: map[string]translationIssue{}}
	for _, p := range batch.Paragraphs {
		d.expected[p.BlockID] = p
	}
	return d
}

// Check the byte count before appending either a whole line or a fragment.
// Return any earlier valid rows even if a later line in this chunk is too long.
func (d *translationJSONL) feed(text string) ([]TranslationBlock, error) {
	var valid []TranslationBlock
	for len(text) > 0 {
		part, rest, terminated := strings.Cut(text, "\n")
		if len(part) > maxTranslationLineBytes-d.buffer.Len() {
			return valid, errTranslationLineLimit
		}
		d.buffer.WriteString(part)
		if !terminated {
			break
		}
		if row := d.line(d.buffer.String()); row != nil {
			valid = append(valid, *row)
		}
		d.buffer.Reset()
		text = rest
	}
	return valid, nil
}

// Called only at a confirmed successful EOF.
func (d *translationJSONL) finish() ([]TranslationBlock, error) {
	return d.feed("\n")
}

func (d *translationJSONL) line(line string) *TranslationBlock {
	if strings.TrimSpace(line) == "" {
		return nil
	}
	d.lines++
	var row struct {
		BlockID string `json:"blockId"`
	}
	parsedLine := line
	err := json.Unmarshal([]byte(parsedLine), &row)
	if err != nil {
		if repaired, changed := repairInvalidJSONEscapes(line); changed {
			if repairedErr := json.Unmarshal([]byte(repaired), &row); repairedErr == nil {
				parsedLine, err = repaired, nil
			}
		}
	}
	if err != nil {
		message := fmt.Sprintf("第 %d 行不是合法的 JSON：%v", d.lines, err)
		// A broken row still names its paragraph when the blockId is readable.
		if id := translationRowID.FindStringSubmatch(line); id != nil {
			if _, ok := d.expected[id[1]]; ok && !d.received[id[1]] {
				d.invalid[id[1]] = translationIssue{"invalid_output", message}
				return nil
			}
		}
		d.malformed++
		if d.firstMalformed == "" {
			d.firstMalformed = message
		}
		return nil
	} // Missing rows are failed at batch completion.
	source, ok := d.expected[row.BlockID]
	if !ok || d.received[row.BlockID] {
		return nil
	} // Never write context, unknown IDs or duplicate output.
	sentences, err := parseTranslation(parsedLine, source.Source)
	if err != nil {
		code := "invalid_output"
		if errors.Is(err, errTranslationSource) {
			code = "source_mismatch"
		}
		d.invalid[row.BlockID] = translationIssue{code, err.Error()}
		return nil
	}
	t := TranslationBlock{BlockID: row.BlockID, SourceHash: source.SourceHash, Status: "complete", Sentences: sentences}
	d.received[row.BlockID] = true
	delete(d.invalid, row.BlockID)
	return &t
}

func parseTranslation(raw, source string) ([]TranslationSentence, error) {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "```") {
		if i := strings.IndexByte(raw, '\n'); i >= 0 {
			raw = strings.TrimSpace(raw[i+1:])
			raw = strings.TrimSpace(strings.TrimSuffix(raw, "```"))
		}
	}
	var out struct {
		Sentences []TranslationSentence `json:"sentences"`
	}
	if json.Unmarshal([]byte(raw), &out) != nil || len(out.Sentences) == 0 {
		return nil, errors.New("译文格式不完整，请重试此段")
	}
	var joined strings.Builder
	for i, sentence := range out.Sentences {
		out.Sentences[i].Anchor = ""
		if strings.TrimSpace(sentence.Source) == "" || strings.TrimSpace(sentence.Target) == "" {
			return nil, errors.New("译文存在空句，请重试此段")
		}
		joined.WriteString(sentence.Source)
		joined.WriteByte(' ')
	}
	normalize := func(v string) string { return strings.Join(strings.Fields(v), "") }
	if normalize(joined.String()) == normalize(source) {
		return out.Sentences, nil
	}
	if !similarText(joined.String(), source) {
		return nil, errTranslationSource
	}
	for i, anchor := range alignAnchors(source, out.Sentences) {
		out.Sentences[i].Anchor = anchor
	}
	return out.Sentences, nil
}
