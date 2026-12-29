package neoread

import (
	"encoding/json"
	"testing"
)

func processingSnapshot(t *testing.T, s *Server) processingView {
	t.Helper()
	response := request(t, s, "GET", "/api/processing", nil)
	var views []processingView
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &views) != nil || len(views) != 1 {
		t.Fatal(response.Code, response.Body.String())
	}
	return views[0]
}

func TestProcessingReadsLegacyConversionFailuresAndWritesOnlyPublicCount(t *testing.T) {
	s, _, _ := completedTranslationFixture(t)
	if _, err := s.Store.DB.Exec(`UPDATE document_processing SET body=json_set(body,'$.conversionFailures',2,'$.conversionsTotal',2)`); err != nil {
		t.Fatal(err)
	}
	if v := processingSnapshot(t, s); v.ConversionsFailed != 2 {
		t.Fatal("legacy count missing from list", v)
	}
	p, err := s.Store.processing("doc")
	if err != nil || p.ConversionsFailed != 2 {
		t.Fatal(p, err)
	}
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	var count int
	var legacy bool
	if err = s.Store.DB.QueryRow(`SELECT json_extract(body,'$.conversionsFailed'),json_type(body,'$.conversionFailures') IS NOT NULL FROM document_processing`).Scan(&count, &legacy); err != nil || count != 2 || legacy {
		t.Fatal(count, legacy, err)
	}
}

func TestLegacyOCRWaitIsLocalUntilItsDependenciesResolve(t *testing.T) {
	s, p, _ := completedTranslationFixture(t)
	p.awaitOCR()
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	for _, reason := range []string{"ocr:", "ocr:p1-b1"} {
		if _, err := s.Store.DB.Exec(`UPDATE document_processing SET body=json_set(body,'$.waitReason',?)`, reason); err != nil {
			t.Fatal(err)
		}
		s.processing.queue.wakeProcessing()
		if v := processingSnapshot(t, s); v.Status != "waiting" || v.WaitReason != "ocr" {
			t.Fatal("legacy OCR wait exposed a block ID or woke as an assistant wait", v)
		}
	}
}
