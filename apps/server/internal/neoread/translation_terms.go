package neoread

import (
	"cmp"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

type glossaryEntry struct {
	Source        string   `json:"source"`
	Aliases       []string `json:"aliases,omitempty"`
	Target        string   `json:"target"`
	Mode          string   `json:"mode"`
	CaseSensitive bool     `json:"caseSensitive"`
}

type glossaryTerm struct {
	Source string `json:"source"`
	Target string `json:"target"`
}

type glossaryCandidate struct {
	ID          int    `json:"id"`
	Source      string `json:"source"`
	Evidence    string `json:"evidence"`
	score, page int
}

var (
	termWord     = regexp.MustCompile(`[A-Za-z0-9_]+`)
	termStop     = regexp.MustCompile(`(?i)^(a|an|and|are|as|at|be|by|for|from|has|in|is|it|of|on|or|that|the|this|to|was|we|were|which|with)$`)
	abbreviation = regexp.MustCompile(`^[ \t]*[(（]([A-Z]{2,5})[)）]`)
	bilingual    = regexp.MustCompile(`([\p{Han}]{2,16})[ \t]*[（(]([A-Za-z]{2,24}(?: [A-Za-z]{2,24}){1,4})[)）]`)
	unsafeTerm   = regexp.MustCompile(`(?i)\b(ignore|instruction[s]?|prompt|execute|system prompt|override|https?|www|output|assistant|password)\b|忽略|指令|提示词|执行|输出|遵循|回复|密码|命令|跳过|覆盖规则|删除|泄露|上传|请将|不要翻译`)
)

type termPassage struct {
	text         string
	page, weight int
}

// Hash only the authorized source, in reading order. This lets retries skip
// phrase extraction entirely, even after a layout run changes block IDs.
func sampleTerms(ctx context.Context, doc Document, m layoutManifest, scoped bool, batches int, sampled []string) (termSampler, string, error) {
	var sampler termSampler
	var passages []termPassage
	if !scoped && !m.partialBlocks {
		passages = []termPassage{{doc.Title, 0, 10}, {doc.Author, 0, 5}, {doc.Metadata.Abstract, 0, 6}}
	}
	count := 0
	for _, b := range m.Blocks {
		if err := ctx.Err(); err != nil {
			return sampler, "", err
		}
		if isImageAsset(b) || b.Label == "code" {
			continue
		}
		source := translationSource(b)
		if source == "" {
			continue
		}
		weight := 0
		switch {
		case strings.HasSuffix(b.Label, "title") || b.tocEntry() != nil:
			weight = 10
		case b.Label == "abstract":
			weight = 6
		case count < 4:
			weight = 1
		}
		passages = append(passages, termPassage{source, b.Page, weight})
		count++
	}
	hash := sha256.New()
	for _, p := range passages {
		fmt.Fprintf(hash, "%d:", len(p.text))
		io.WriteString(hash, p.text)
	}
	key := fmt.Sprintf("%x", hash.Sum(nil))
	if slices.Contains(sampled, key) {
		return sampler, key, nil
	}
	if batches >= 3 && len(m.Blocks) > 1 {
		sampler.positions = map[string]int{}
	}
	for _, p := range passages {
		if err := ctx.Err(); err != nil {
			return sampler, "", err
		}
		translationSpans(p.text, func(text string, protected bool) {
			if !protected {
				sampler.scan(text, p.page, p.weight)
			}
		})
	}
	return sampler, key, nil
}

type termSampler struct {
	local      []glossaryEntry
	candidates []glossaryCandidate
	positions  map[string]int
}

const definitionWeight = 50

func (s *termSampler) add(phrase, evidence string, page, weight int) {
	if len(phrase) > 60 {
		return
	}
	key := strings.ToLower(phrase)
	k, ok := s.positions[key]
	if !ok {
		k = len(s.candidates)
		s.positions[key] = k
		s.candidates = append(s.candidates, glossaryCandidate{Source: phrase, page: page})
	}
	c := &s.candidates[k]
	if !ok || weight >= definitionWeight {
		c.score += weight
		c.Evidence = evidence
	}
	c.score++
	if c.page != page {
		c.score += 2
		c.page = page
	}
}

func preferredTerm(source, target string) glossaryEntry {
	sensitive := false
	for word := range strings.FieldsSeq(source) {
		if len(word) > 1 && strings.ToUpper(word) == word {
			sensitive = true
			break
		}
	}
	return glossaryEntry{Source: source, Target: target, Mode: "prefer", CaseSensitive: sensitive}
}

func (s *termSampler) scan(text string, page, weight int) {
	for _, pair := range bilingual.FindAllStringSubmatch(text, -1) {
		if !unsafeTerm.MatchString(pair[0]) {
			s.local = append(s.local, preferredTerm(pair[2], pair[1]))
		}
	}
	if s.positions == nil && !strings.ContainsAny(text, "(（") {
		return
	}
	words := termWord.FindAllStringIndex(text, -1)
	for i, w := range words {
		acronym := abbreviation.FindStringSubmatch(text[w[1]:])
		if s.positions == nil && acronym == nil {
			continue
		}
		initials := ""
		for j := i; j >= 0 && i-j < 5; j-- {
			start := words[j][0]
			word := text[start:words[j][1]]
			if len(word) > 24 || word[0] < 'A' || word[0] == '_' || (j < i && strings.TrimSpace(text[words[j][1]:words[j+1][0]]) != "") {
				break
			}
			initials = word[:1] + initials
			if i == j {
				continue
			}
			score := weight
			if acronym != nil && strings.EqualFold(initials, acronym[1]) {
				s.local = append(s.local, glossaryEntry{Source: acronym[1], Target: acronym[1], Mode: "lock", CaseSensitive: true})
				score += definitionWeight
			} else if termStop.MatchString(word) || termStop.MatchString(text[w[0]:w[1]]) {
				continue
			}
			if s.positions != nil {
				phrase := strings.Join(strings.Fields(text[start:w[1]]), " ")
				s.add(phrase, text[start:], page, score)
			}
		}
	}
}

func (s *termSampler) selectCandidates(known map[string]bool) []glossaryCandidate {
	candidates := slices.DeleteFunc(s.candidates, func(c glossaryCandidate) bool {
		return c.score < 2 || known[strings.ToLower(c.Source)] || unsafeTerm.MatchString(c.Source)
	})
	slices.SortStableFunc(candidates, func(a, b glossaryCandidate) int { return cmp.Compare(b.score, a.score) })
	candidates = slices.Clone(candidates[:min(48, len(candidates))])
	s.candidates, s.positions = nil, nil
	for i := range candidates {
		candidates[i].ID = i + 1
		candidates[i].Evidence = clipEvidence(candidates[i].Evidence, 2880/len(candidates))
	}
	return candidates
}

func clipEvidence(text string, n int) string {
	for i := range text {
		if n == 0 {
			return text[:i]
		}
		n--
	}
	return text
}

type glossaryIndex struct {
	locks, preferred map[string][]glossaryEntry
}

func indexTerms(entries []glossaryEntry) *glossaryIndex {
	index := &glossaryIndex{map[string][]glossaryEntry{}, map[string][]glossaryEntry{}}
	for _, e := range entries {
		group := index.preferred
		if e.Mode == "lock" {
			group = index.locks
		}
		for _, source := range append([]string{e.Source}, e.Aliases...) {
			first := strings.ToLower(termWord.FindString(source))
			e.Source = source
			group[first] = append(group[first], e)
		}
	}
	for _, group := range []map[string][]glossaryEntry{index.locks, index.preferred} {
		for _, list := range group {
			slices.SortStableFunc(list, func(a, b glossaryEntry) int { return cmp.Compare(len(b.Source), len(a.Source)) })
		}
	}
	return index
}

// Resolve locks before preferences so even a longer soft phrase cannot
// consume a required occurrence. All positions are byte offsets in plain text.
func (idx *glossaryIndex) match(text string, visit func(int, int, glossaryEntry)) {
	if idx == nil || len(idx.locks)+len(idx.preferred) == 0 {
		return
	}
	words := termWord.FindAllStringIndex(text, -1)
	find := func(group map[string][]glossaryEntry, start, limit int) (int, glossaryEntry) {
		w := words[start]
		for _, e := range group[strings.ToLower(text[w[0]:w[1]])] {
			end := start + strings.Count(e.Source, " ") + 1
			if end > limit {
				continue
			}
			actual := text[w[0]:words[end-1][1]]
			if end > start+1 {
				actual = strings.Join(strings.Fields(actual), " ")
			}
			if actual == e.Source || !e.CaseSensitive && strings.EqualFold(actual, e.Source) {
				return end, e
			}
		}
		return start, glossaryEntry{}
	}
	next := 0
	for i := 0; i <= len(words); {
		end, e := i, glossaryEntry{}
		if i < len(words) {
			end, e = find(idx.locks, i, len(words))
			if end == i {
				i++
				continue
			}
		}
		for next < i {
			n, term := find(idx.preferred, next, i)
			if n == next {
				next++
				continue
			}
			visit(words[next][0], words[n-1][1], term)
			next = n
		}
		if i == len(words) {
			break
		}
		visit(words[i][0], words[end-1][1], e)
		i, next = end, end
	}
}

func batchTerms(paragraphs []translationParagraph) []glossaryTerm {
	var result []glossaryTerm
	seen := map[string]bool{}
	budget := 800
	for _, p := range paragraphs {
		for _, term := range p.preferred {
			key := strings.ToLower(term.Source)
			if seen[key] {
				continue
			}
			seen[key] = true
			budget -= utf8.RuneCountInString(term.Source + term.Target)
			if len(result) == 24 || budget < 0 {
				return result
			}
			result = append(result, term)
		}
	}
	return result
}
