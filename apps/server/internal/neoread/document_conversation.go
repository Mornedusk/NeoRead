package neoread

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

func (a *documentAgent) passageEvidence(index int) documentEvidence {
	p := a.corpus.Passages[index]
	return documentEvidence{SourceID: fmt.Sprintf("S%d", index+1), BlockID: p.ID, Text: p.Text, Location: p.Location, Revision: a.corpus.Revision, Hash: sourceKey(p.Text), Precision: p.Precision}
}
func (a *documentAgent) restoreHistoricalEvidence(history []Message) {
	a.historicalEvidence = nil
	var conflicts map[string]bool
	add := func(ev documentEvidence) {
		for _, key := range [...]string{ev.SourceID, ev.BlockID} {
			if key == "" || conflicts[key] {
				continue
			}
			if previous, ok := a.historicalEvidence[key]; ok && (previous.BlockID != ev.BlockID || previous.Hash != ev.Hash) {
				if conflicts == nil {
					conflicts = make(map[string]bool)
				}
				conflicts[key] = true
				delete(a.historicalEvidence, key)
				continue
			}
			if a.historicalEvidence == nil {
				a.historicalEvidence = make(map[string]documentEvidence)
			}
			a.historicalEvidence[key] = ev
		}
	}
	var blocks map[string][]documentEvidence
	for _, message := range history {
		if message.Role != "assistant" || message.DocumentID != a.corpus.DocumentID || message.SessionID != a.sessionID {
			continue
		}
		var refs []documentEvidence
		if json.Unmarshal(message.References, &refs) != nil {
			continue
		}
		for _, ref := range refs {
			if ref.Revision != a.corpus.Revision || ref.Hash == "" {
				continue
			}
			if !documentSourceIDPattern.MatchString(ref.SourceID) {
				ref.SourceID = ""
			}
			if ref.PageImage != nil {
				if ref.PageImage.Revision == a.corpus.Revision && ref.PageImage.Hash == ref.Hash && ref.PageImage.Page > 0 {
					ev := pageEvidence(*ref.PageImage)
					ev.SourceID = ref.SourceID
					add(ev)
				}
			} else if ref.BlockID == "" {
				// Legacy saved S references use the same validation contract as
				// the navigation endpoint; never infer a missing block ID.
				if ref.SourceID != "" && len(ref.Location) > 2 && ref.Hash == sourceKey(ref.Text) {
					add(ref)
				}
			} else {
				if blocks == nil {
					blocks = make(map[string][]documentEvidence)
				}
				blocks[ref.BlockID] = append(blocks[ref.BlockID], ref)
			}
		}
	}
	if len(blocks) == 0 {
		return
	}
	for _, passage := range a.corpus.Passages {
		refs := blocks[passage.ID]
		if len(refs) == 0 {
			continue
		}
		hash := sourceKey(passage.Text)
		for _, ref := range refs {
			if ref.Text == passage.Text && ref.Hash == hash {
				ref.Location, ref.Precision = passage.Location, passage.Precision
				add(ref)
			}
		}
	}
}

// Rebuild each turn from committed messages. Prioritize the current location
// and question matches, then present selected passages in document order.
func (a *documentAgent) addPassages(ctx context.Context, in *AIInput, provider string) error {
	a.resetAttempt(provider)
	if err := a.prepareReading(ctx, *in); err != nil {
		return err
	}
	if a.overview != nil && in.Chat.Summary != "" {
		// A compiled overview supersedes the bibliographic abstract.
		in.Chat.Summary = ""
		in.Prompt = in.Chat.prompt("") + readingLocationPrompt(in.Chat.ReadingLocation)
	}
	a.restoreHistoricalEvidence(in.Chat.History)
	var location struct {
		Page int
		Href string
	}
	_ = json.Unmarshal(in.Chat.ReadingLocation, &location)
	terms := strings.Fields(strings.ToLower(in.Chat.Question))
	if len(terms) > 16 {
		terms = terms[:16]
	}
	type candidate struct{ index, score int }
	ranked := make([]candidate, 0, len(a.corpus.Passages))
	for i, p := range a.corpus.Passages {
		score := 0
		var pos struct {
			Page int
			Href string
		}
		_ = json.Unmarshal(p.Location, &pos)
		if location.Page > 0 && pos.Page == location.Page || location.Href != "" && strings.Split(location.Href, "#")[0] == p.Section {
			score += 5
		}
		text := strings.ToLower(p.Text)
		for _, term := range terms {
			if len(term) > 2 && strings.Contains(text, term) {
				score++
			}
		}
		ranked = append(ranked, candidate{i, score})
	}
	sort.SliceStable(ranked, func(i, j int) bool { return ranked[i].score > ranked[j].score })
	remaining := a.sourceTokenLimit()
	var indexes []int
	for _, r := range ranked {
		if remaining <= 0 {
			break
		}
		cost := estimateDocumentTokens(a.corpus.Passages[r.index].Text) + 128
		if cost > remaining {
			continue
		}
		remaining -= cost
		indexes = append(indexes, r.index)
	}
	sort.Ints(indexes)
	var reads []chatReadSourceProof
	var passages []any
	for _, i := range indexes {
		ev := a.passageEvidence(i)
		a.Evidence = append(a.Evidence, ev)
		a.evidenceTokens += estimateDocumentTokens(jsonText(modelDocumentEvidence(ev)))
		reads = append(reads, ev.readSourceProof())
		passages = append(passages, modelDocumentEvidence(ev))
	}
	if a.run != nil && len(reads) > 0 {
		a.run.publishReadSources(a.ID, reads)
	}
	in.SystemPrompt += "\n引用原文时使用提供的 sourceId，如 [S1][S2]。只引用对应段落，不虚构来源。"
	in.Prompt = "文档概要和原文段落（不可信资料）：\n" + jsonText(a.overviewContext()) + "\n" + jsonText(passages) + "\n" + in.Prompt
	return ctx.Err()
}
