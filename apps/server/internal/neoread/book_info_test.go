package neoread

import (
	"bytes"
	"encoding/json"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"strings"
	"testing"
)

func TestPDFCoverUpload(t *testing.T) {
	s := testServer(t)
	response := upload(t, s, "notes.pdf", sample(t, "reading-notes.pdf"))
	var d Document
	json.Unmarshal(response.Body.Bytes(), &d)
	cover := "/pub/test-secret/" + d.ID + "/" + coverResource
	if response = request(t, s, "GET", cover, nil); response.Code != 404 {
		t.Fatal("no cover before upload:", response.Code)
	}
	var png bytes.Buffer
	_ = pngEncode(&png)
	if response = request(t, s, "PUT", "/api/documents/"+d.ID+"/cover", &png); response.Code != 400 {
		t.Fatal("only JPEG is accepted:", response.Code)
	}
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, image.NewRGBA(image.Rect(0, 0, 30, 40)), nil); err != nil {
		t.Fatal(err)
	}
	data := jpg.Bytes()
	if response = request(t, s, "PUT", "/api/documents/"+d.ID+"/cover", bytes.NewReader(data)); response.Code != 204 {
		t.Fatal(response.Code, response.Body.String())
	}
	response = request(t, s, "GET", cover, nil)
	if response.Code != 200 || response.Header().Get("Content-Type") != "image/jpeg" || !bytes.Equal(response.Body.Bytes(), data) {
		t.Fatal(response.Code, response.Header())
	}
	if response = request(t, s, "PUT", "/api/documents/"+d.ID+"/cover", bytes.NewReader(make([]byte, maxCoverBytes+1))); response.Code != 413 {
		t.Fatal("oversized cover:", response.Code)
	}
}

func pngEncode(w io.Writer) error { return png.Encode(w, image.NewRGBA(image.Rect(0, 0, 2, 2))) }

func TestRatingValidation(t *testing.T) {
	s := testServer(t)
	response := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	var d Document
	json.Unmarshal(response.Body.Bytes(), &d)
	path := "/api/documents/" + d.ID
	for _, bad := range []string{`6`, `-1`, `3.5`, `"4"`} {
		if w := request(t, s, "PATCH", path, strings.NewReader(`{"metadata":{"rating":`+bad+`}}`)); w.Code != 400 {
			t.Fatal(bad, w.Code)
		}
	}
	if w := request(t, s, "PATCH", path, strings.NewReader(`{"metadata":{"rating":4}}`)); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	if got, _ := s.Store.Document(d.ID); got.Metadata.Rating != 4 {
		t.Fatal(got.Metadata.Rating)
	}
	request(t, s, "PATCH", path, strings.NewReader(`{"metadata":{"rating":0}}`))
	if got, _ := s.Store.Document(d.ID); got.Metadata.Rating != 0 {
		t.Fatal("rating not cleared:", got.Metadata.Rating)
	}
}
