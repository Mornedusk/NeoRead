package neoread

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"unicode/utf8"
)

const maxTranslationLineBytes = 1 << 20

var errTranslationLineLimit = errors.New("译文单行超过大小限制")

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

// Only an unescaped literal target key can enable repair. Never reinterpret
// a legal JSON control escape, an identifier, or structural punctuation.
func repairInvalidJSONEscapes(line string) (string, bool) {
	var out strings.Builder
	copied := 0
	for i := 0; i < len(line); i++ {
		if line[i] != '"' {
			continue
		}
		key := i
		i++
		for i < len(line) && line[i] != '"' {
			if line[i] == '\\' {
				i++
			}
			i++
		}
		if i >= len(line) || line[key:i+1] != "\"target\"" {
			continue
		}
		rest := strings.TrimLeft(line[i+1:], " \t")
		if !strings.HasPrefix(rest, ":") {
			continue
		}
		rest = strings.TrimLeft(rest[1:], " \t")
		if !strings.HasPrefix(rest, "\"") {
			continue
		}
		i = len(line) - len(rest) + 1
		math := false
		for ; i < len(line) && line[i] != '"'; i++ {
			if line[i] == '$' {
				math = !math
			}
			if line[i] != '\\' || i+1 >= len(line) {
				continue
			}
			next := line[i+1]
			if next == '(' || next == '[' {
				math = true
			} else if next == ')' || next == ']' {
				math = false
			}
			command := next >= 'a' && next <= 'z' && i+2 < len(line) && line[i+2] >= 'a' && line[i+2] <= 'z'
			latex := strings.ContainsRune("()[]$", rune(next)) || math && (command || strings.ContainsRune("%_{} ,;!", rune(next)))
			if latex && !strings.ContainsRune("\"\\/bfnrtu", rune(next)) {
				out.WriteString(line[copied:i])
				out.WriteByte('\\')
				copied = i
			}
			i++
		}
	}
	if copied == 0 {
		return line, false
	}
	out.WriteString(line[copied:])
	return out.String(), true
}

func decodeTranslationRow(line string) (id, target string, ok bool) {
	if !utf8.ValidString(line) {
		return "", "", false
	}
	line, _ = repairInvalidJSONEscapes(line)
	d := json.NewDecoder(strings.NewReader(line))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return "", "", false
	}
	seen := map[string]bool{}
	for d.More() {
		k, err := d.Token()
		key, _ := k.(string)
		if err != nil || seen[key] || key != "blockId" && key != "target" {
			return "", "", false
		}
		seen[key] = true
		token, err := d.Token()
		value, valid := token.(string)
		if err != nil || !valid {
			return "", "", false
		}
		if key == "blockId" {
			id = value
		} else {
			target = value
		}
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return "", "", false
	}
	_, err := d.Token()
	return id, target, len(seen) == 2 && err == io.EOF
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
	id, target, ok := decodeTranslationRow(line)
	if !ok {
		message := fmt.Sprintf("第 %d 行不是合法的段落 JSON", d.lines)
		if match := translationRowID.FindStringSubmatch(line); match != nil {
			if _, expected := d.expected[match[1]]; expected && !d.received[match[1]] {
				d.invalid[match[1]] = translationIssue{"invalid_output", message}
				return nil
			}
		}
		d.malformed++
		if d.firstMalformed == "" {
			d.firstMalformed = message
		}
		return nil
	}
	p, expected := d.expected[id]
	if !expected || d.received[id] {
		return nil
	}
	target, issue := validateTarget(p, target)
	if issue.code != "" {
		d.invalid[id] = issue
		return nil
	}
	d.received[id] = true
	delete(d.invalid, id)
	return &TranslationBlock{BlockID: id, SourceHash: p.SourceHash, Status: "complete", Target: target}
}
