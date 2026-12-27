package neoread

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func venueTestDocument(t *testing.T, s *Server, metadata PaperMetadata) Document {
	t.Helper()
	id := id()
	_, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,by_chapter,metadata) VALUES(?,?,?,?,?,?,?,?,?)", id, "pdf", "A Reliable Paper Title", "", 1, now(), now(), false, jsonText(metadata))
	if err != nil {
		t.Fatal(err)
	}
	d, err := s.Store.Document(id)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestVenueShortManualValidationAndInvalidation(t *testing.T) {
	for range 20 {
		m := PaperMetadata{Venue: "Old Venue", VenueShort: "OLD"}
		if err := m.ApplyManual(map[string]json.RawMessage{"venue": json.RawMessage(`"New Venue"`), "venueShort": json.RawMessage(`"NEW"`)}); err != nil || m.VenueShort != "NEW" {
			t.Fatal(m, err)
		}
		if err := m.ApplyManual(map[string]json.RawMessage{"venue": json.RawMessage(`"Another Venue"`)}); err != nil || m.VenueShort != "" {
			t.Fatal(m, err)
		}
		if err := m.ApplyManual(map[string]json.RawMessage{"venueShort": json.RawMessage(`123`)}); err == nil {
			t.Fatal("accepted numeric abbreviation")
		}
	}
	m := PaperMetadata{Venue: "Automatic Venue", VenueShort: "OLD"}
	m.Merge(PaperMetadata{Venue: "Automatic Venue", VenueShort: "NEW"}, "lookup")
	if m.VenueShort != "NEW" {
		t.Fatal(m)
	}
	m.Merge(PaperMetadata{Venue: "Automatic Venue"}, "lookup")
	if m.VenueShort != "NEW" {
		t.Fatal("refreshing the same venue discarded its resolved abbreviation", m)
	}
	m.Merge(PaperMetadata{Venue: "automatic venue"}, "lookup")
	if m.Venue != "automatic venue" || m.VenueShort != "NEW" {
		t.Fatal("case-only lookup discarded the abbreviation or changed the returned spelling", m)
	}
	m.VenueShort = "OLD"
	m.Merge(PaperMetadata{Venue: "Other Venue"}, "lookup")
	if m.VenueShort != "" {
		t.Fatal(m)
	}
}

func TestVenuePatchKeepsAbbreviationUnlessChanged(t *testing.T) {
	for _, source := range []string{"lookup", "manual"} {
		for _, tc := range []struct {
			name, patch, venue, short string
		}{
			{"date only", `{"date":"2024"}`, "Old Venue", "OLD"},
			{"same venue with date", `{"venue":"Old Venue","date":"2024"}`, "Old Venue", "OLD"},
			{"normalized same venue", `{"venue":"  Old Venue  ","date":"2024"}`, "Old Venue", "OLD"},
			{"case-only venue", `{"venue":"old venue","date":"2024"}`, "old venue", "OLD"},
			{"case and outer whitespace", `{"venue":"  OLD VENUE  ","date":"2024"}`, "OLD VENUE", "OLD"},
			{"case-only venue with explicit clear", `{"venue":"old venue","venueShort":"","date":"2024"}`, "old venue", ""},
			{"clear abbreviation", `{"venue":"Old Venue","venueShort":"","date":"2024"}`, "Old Venue", ""},
			{"edit abbreviation", `{"venueShort":"NEW","date":"2024"}`, "Old Venue", "NEW"},
			{"change venue", `{"venue":"New Venue","date":"2024"}`, "New Venue", ""},
			{"change both", `{"venue":"New Venue","venueShort":"NEW","date":"2024"}`, "New Venue", "NEW"},
		} {
			t.Run(source+"/"+tc.name, func(t *testing.T) {
				s := testServer(t)
				d := venueTestDocument(t, s, PaperMetadata{
					Venue: "Old Venue", VenueShort: "OLD",
					Sources: map[string]string{"venue": source, "venueShort": source},
				})
				w := request(t, s, "PATCH", "/api/documents/"+d.ID, strings.NewReader(`{"metadata":`+tc.patch+`}`))
				var updated Document
				if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &updated) != nil {
					t.Fatal(w.Code, w.Body.String())
				}
				saved, err := s.Store.Document(d.ID)
				if err != nil {
					t.Fatal(err)
				}
				for _, got := range []Document{updated, saved} {
					if got.Metadata.Venue != tc.venue || got.Metadata.VenueShort != tc.short || got.Metadata.Date != "2024" {
						t.Fatalf("unexpected metadata after patch: %+v", got.Metadata)
					}
					if tc.short == "OLD" && got.Metadata.Sources["venueShort"] != source {
						t.Fatalf("unchanged abbreviation lost its source: %+v", got.Metadata)
					}
					if tc.name == "change venue" && got.Metadata.Sources["venueShort"] != "" {
						t.Fatalf("changed venue retained an unrelated abbreviation origin: %+v", got.Metadata)
					}
				}
			})
		}
	}
}

func TestVenueLookupReplacesManualValues(t *testing.T) {
	for _, tc := range []struct {
		name, venue, manual, source string
		found                       PaperMetadata
	}{
		{"same venue with automatic abbreviation", "Original Venue", "USER", "lookup", PaperMetadata{Venue: "Original Venue", VenueShort: "AUTO"}},
		{"changed venue without abbreviation", "Original Venue", "USER", "lookup", PaperMetadata{Venue: "Published Venue"}},
		{"changed venue with abbreviation", "Original Venue", "USER", "lookup", PaperMetadata{Venue: "Published Venue", VenueShort: "AUTO"}},
		{"manually cleared abbreviation", "Original Venue", "", "lookup", PaperMetadata{Venue: "Original Venue", VenueShort: "AUTO"}},
		{"Agent fills cleared venue and abbreviation", "", "", "venue-agent", PaperMetadata{Venue: "Published Venue", VenueShort: "AUTO"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := PaperMetadata{Venue: tc.venue}
			if err := m.ApplyManual(map[string]json.RawMessage{"venue": json.RawMessage(jsonText(tc.venue)), "venueShort": json.RawMessage(jsonText(tc.manual))}); err != nil {
				t.Fatal(err)
			}
			m.Merge(tc.found, tc.source)
			if m.Venue != tc.found.Venue || m.VenueShort != tc.found.VenueShort || m.Sources["venueShort"] != "lookup" || m.Sources["venue"] != "lookup" {
				t.Fatalf("lookup did not replace previous edits: %+v", m)
			}
		})
	}
}

func TestVenueAgentCanceledSaveAndLookupAfterClearing(t *testing.T) {
	s := testServer(t)
	d := venueTestDocument(t, s, PaperMetadata{})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, _ = s.library.applyFound(d.ID, PaperMetadata{Venue: "Wrong", VenueShort: "W"}, "", "venue-agent", "", ctx)
	got, err := s.Store.Document(d.ID)
	if err != nil || got.Metadata.Venue != "" || got.Metadata.VenueShort != "" {
		t.Fatal(got, err)
	}
	if w := request(t, s, "PATCH", "/api/documents/"+d.ID, strings.NewReader(`{"metadata":{"venue":""}}`)); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	got, err = s.library.applyFound(d.ID, PaperMetadata{Venue: "Published Venue", VenueShort: "PV"}, "", "venue-agent", "")
	if err != nil || got.Metadata.Venue != "Published Venue" || got.Metadata.VenueShort != "PV" {
		t.Fatal(got, err)
	}
}
