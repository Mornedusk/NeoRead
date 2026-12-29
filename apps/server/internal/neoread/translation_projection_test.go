package neoread

import (
	"encoding/json"
	"os"
	"testing"
)

func TestProjectTargetGolden(t *testing.T) {
	data, err := os.ReadFile("testdata/target_projection.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Target, Visible, Quote, Raw string
		Start, End                  int
		Safe                        bool
	}
	if err = json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Target, func(t *testing.T) {
			p := projectTarget(c.Target)
			if p.visible != c.Visible {
				t.Fatalf("visible %q, want %q", p.visible, c.Visible)
			}
			atoms, ok := p.selection(c.Start, c.End)
			if !ok {
				t.Fatal("invalid selection", p.atoms)
			}
			if got, ok := textMarkSlice(p.visible, c.Start, c.End); !ok || got != c.Quote {
				t.Fatal(got, ok)
			}
			if got := c.Target[atoms[0].src:atoms[len(atoms)-1].stop]; got != c.Raw {
				t.Fatalf("source %q, want %q", got, c.Raw)
			}
			for _, atom := range atoms {
				if atom.safe != c.Safe {
					t.Fatal(atom)
				}
				for j := atom.start + 1; j < atom.end; j++ {
					if _, ok := p.selection(atom.start, j); ok {
						t.Fatal("split end", j)
					}
					if _, ok := p.selection(j, atom.end); ok {
						t.Fatal("split start", j)
					}
				}
			}
		})
	}
}

func TestProjectTargetStrictUTF16(t *testing.T) {
	for _, bounds := range [][2]int{{-1, 1}, {0, 0}, {3, 2}, {2, 3}, {1, 2}, {0, 5}} {
		if _, ok := textMarkSlice("甲😀乙", bounds[0], bounds[1]); ok {
			t.Fatal(bounds)
		}
	}
	if got, ok := textMarkSlice("甲😀乙", 3, 4); !ok || got != "乙" {
		t.Fatal(got, ok)
	}
}

func TestRecoveryVerifiedContextAndUTF16(t *testing.T) {
	for _, c := range []struct {
		target, quote, saved string
		start, end           int
		want                 quoteMatch
	}{
		{"甲😀Ａ　Ｂ乙", "A B", "", 0, 0, quoteMatch{3, 6, "Ａ　Ｂ"}},
		{"结果结果", "结果", "结果结果", 2, 4, quoteMatch{2, 4, "结果"}},
		{"前😀甲词乙词", "词", "甲词乙词", 3, 4, quoteMatch{6, 7, "词"}},
		{"甲词乙词甲词乙词", "词", "甲词乙词", 3, 4, quoteMatch{}},
		{"甲词乙词", "词", "错误快照", 1, 2, quoteMatch{}},
		{"甲词乙词", "词", "", 3, 4, quoteMatch{}},
		{"ＡＢ 与 A B", "AB", "", 0, 0, quoteMatch{}},
		{"AAAA", "AAA", "", 0, 0, quoteMatch{}},
		{"甲 $a+b$ 乙", "a+b", "", 0, 0, quoteMatch{}},
		{"甲 \\(a+b\\) 乙", "$a+b$", "", 0, 0, quoteMatch{2, 7, "$a+b$"}},
	} {
		got, ok := projectTarget(c.target).matchQuote(c.quote, c.saved, c.start, c.end)
		if got != c.want || ok != (c.want.text != "") {
			t.Errorf("%+v got %+v, %v", c, got, ok)
		}
	}
}

func TestRecoveryTablePrefixRequiresMatchingVersion(t *testing.T) {
	model := newMarkTextModel([]string{"甲词乙词"})
	part := translationMarkRange{Quote: "词", TargetText: "甲词乙词", RenderedText: "识别中甲词乙词", Start: 6, End: 7}
	if got, _ := model.locate(part); got != (quoteMatch{3, 4, "词"}) {
		t.Fatal(got)
	}
	part.TargetText = "旧甲词乙词"
	if _, atoms := model.locate(part); len(atoms) != 0 {
		t.Fatal("stale prefix guessed an occurrence")
	}
}
