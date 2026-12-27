package neoread

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSearchToolsCountQueryCharacters(t *testing.T) {
	s, doc := originalDocumentFixture(t)
	chat := &chatInput{server: s.library, DocumentID: "doc"}

	for _, length := range []int{documentSearchQueryMaxLength, documentSearchQueryMaxLength + 1} {
		args := json.RawMessage(jsonText(map[string]string{"query": strings.Repeat("文", length)}))
		wantInvalid := length > documentSearchQueryMaxLength

		response, err := doc.call(t.Context(), "search_document", args)
		if err != nil || strings.Contains(string(response), "invalid_arguments") != wantInvalid {
			t.Fatalf("document search rejected=%v: %s (%v)", wantInvalid, response, err)
		}
		response, err = chat.callLibraryTool(t.Context(), "library_search", args, "query")
		if err != nil || strings.Contains(string(response), "invalid_arguments") != wantInvalid {
			t.Fatalf("library search rejected=%v: %s (%v)", wantInvalid, response, err)
		}
	}
}

func TestLibraryReadPaginatesLargeBlockWithoutLosingText(t *testing.T) {
	block := textBlock{ID: "b", Unit: 1, Text: strings.Repeat("原文", 600), Translation: strings.Repeat("translation", 400)}
	var source, translation strings.Builder
	offset := 0
	for {
		page, next := libraryTextPage([]textBlock{block}, offset, 1)
		if len(page) != 1 || page[0].ID != block.ID || page[0].Part != offset+1 ||
			!json.Valid([]byte(jsonText(page))) {
			t.Fatalf("unexpected next chunk at offset %d", offset)
		}
		source.WriteString(page[0].Text)
		translation.WriteString(page[0].Translation)
		if next == nil {
			break
		}
		offset = *next
	}
	if source.String() != block.Text || translation.String() != block.Translation {
		t.Fatal("paginating lost original or translated text")
	}
}

func TestLibrarySearchPagesThroughMatchingBlocks(t *testing.T) {
	chat := chatInput{server: textFixture(t).library, DocumentID: "doc"}
	first, err := chat.librarySearch(t.Context(), json.RawMessage(`{"query":"e","limit":2}`), &libraryToolReport{})
	if err != nil {
		t.Fatal(err)
	}
	type page struct {
		Items      []searchHit `json:"items"`
		NextOffset int         `json:"nextOffset"`
	}
	result := decodeBody[page](t, []byte(jsonText(first)))
	if len(result.Items) != 2 || result.Items[0].BlockID != "p1-b2" || result.Items[1].BlockID != "p2-b1" || result.NextOffset != 2 {
		t.Fatalf("unexpected first page: %+v", result)
	}
	second, err := chat.librarySearch(t.Context(), json.RawMessage(`{"query":"e","limit":2,"offset":2}`), &libraryToolReport{})
	if err != nil {
		t.Fatal(err)
	}
	result = decodeBody[page](t, []byte(jsonText(second)))
	if len(result.Items) != 1 || result.Items[0].BlockID != "p2-b2" || result.NextOffset != 0 {
		t.Fatalf("unexpected last page: %+v", result)
	}
}
