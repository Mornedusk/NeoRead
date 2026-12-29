package neoread

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func listTrash(t *testing.T, s *Server) []Document {
	t.Helper()
	w := request(t, s, "GET", "/api/trash", nil)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var docs []Document
	if err := json.Unmarshal(w.Body.Bytes(), &docs); err != nil {
		t.Fatal(err)
	}
	return docs
}
func TestTrashKeepsDataUntilPurged(t *testing.T) {
	s := testServer(t)
	d := organizationDoc(t, s)
	if _, err := s.Store.DB.Exec(`INSERT INTO annotations VALUES('note', ?, '{}')`, d.ID); err != nil {
		t.Fatal(err)
	}
	if w := request(t, s, "POST", "/api/documents/"+d.ID+"/trash", nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	docs, _ := s.Store.Documents()
	if len(docs) != 0 {
		t.Fatalf("trashed document still listed: %+v", docs)
	}
	trash := listTrash(t, s)
	if len(trash) != 1 || trash[0].ID != d.ID || trash[0].DeletedAt == "" {
		t.Fatalf("trash: %+v", trash)
	}
	if _, _, err := s.beginDocumentTask(context.Background(), d.ID); err == nil {
		t.Fatal("trashed document can start work")
	}
	var notes int
	s.Store.DB.QueryRow("SELECT count(*) FROM annotations WHERE document_id=?", d.ID).Scan(&notes)
	if _, err := os.Stat(s.Store.File(d)); err != nil || notes != 1 {
		t.Fatalf("trash removed data: %v notes=%d", err, notes)
	}
	// Repeating the request is harmless.
	if w := request(t, s, "POST", "/api/documents/"+d.ID+"/trash", nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w := request(t, s, "POST", "/api/documents/"+d.ID+"/restore", nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if docs, _ = s.Store.Documents(); len(docs) != 1 || docs[0].DeletedAt != "" {
		t.Fatalf("restore: %+v", docs)
	}
	if w := request(t, s, "POST", "/api/documents/missing/trash", nil); w.Code != 404 {
		t.Fatalf("missing: %d", w.Code)
	}
}
func TestTrashStopsAndRequeuesRunningWork(t *testing.T) {
	s := testServer(t)
	d := paperDoc(t, s, sample(t, "reading-notes.pdf"))
	p, _ := s.Store.processing(d.ID)
	p.Status = "running"
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	ctx, finish, err := s.beginDocumentTask(context.Background(), d.ID)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		<-ctx.Done()
		// The worker reports an interrupted run as failed before it exits.
		p.Status, p.Detail = "failed", "PDF 解析未完成"
		_ = s.Store.saveProcessing(p)
		finish()
	}()
	if w := request(t, s, "POST", "/api/documents/"+d.ID+"/trash", nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	got, _ := s.Store.processing(d.ID)
	if got.Status != "queued" {
		t.Fatalf("interrupted work not requeued: %+v", got)
	}
	// The processing queue skips trashed documents.
	var queued int
	s.Store.DB.QueryRow("SELECT count(*) FROM document_processing p JOIN documents d ON d.id=p.document_id WHERE p.status='queued' AND d.deleted_at=''").Scan(&queued)
	if queued != 0 {
		t.Fatal("trashed document is still eligible for processing")
	}
}
func TestTrashDuringClaimDoesNotBlockOtherDocuments(t *testing.T) {
	s := testServer(t)
	q := s.processing.queue
	other := paperDoc(t, s, testPDF(1))
	_, _, otherTask, err := q.claim(t.Context(), "learning")
	if err != nil {
		t.Fatal(err)
	}
	d := paperDoc(t, s, testPDF(2))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	// recordProcessing publishes telemetry after the running write but before
	// claim registers active. Hold that barrier until trash is waiting too.
	s.Store.telemetryMu.Lock()
	resume := sync.OnceFunc(s.Store.telemetryMu.Unlock)
	defer resume()
	claimed := make(chan error, 1)
	go func() {
		p, work, task, err := q.claim(ctx, "learning")
		if err == nil {
			<-work.Done()
			q.finish(p.DocumentID, task)
		}
		claimed <- err
	}()
	waitFor := func(reason string, ready func() bool) {
		t.Helper()
		for !ready() {
			select {
			case <-ctx.Done():
				t.Fatal(reason)
			case <-time.After(time.Millisecond):
			}
		}
	}
	waitFor("claim did not write running", func() bool {
		p, err := s.Store.processing(d.ID)
		return err == nil && p.Status == "running"
	})
	trashed := make(chan int, 1)
	go func() {
		_, code, _ := s.library.moveToTrash(ctx, d.ID)
		trashed <- code
	}()
	waitFor("trash did not serialize with claim", func() bool {
		q.control.mu.Lock()
		defer q.control.mu.Unlock()
		entry := q.control.entries[d.ID]
		return entry != nil && entry.users == 2
	})
	otherDone := make(chan bool, 1)
	go func() {
		found := q.activeTask(other.ID) == otherTask
		q.finish(other.ID, otherTask)
		otherDone <- found && q.activeTask(other.ID) == nil
	}()
	select {
	case ok := <-otherDone:
		if !ok {
			t.Fatal("other document lost its active task")
		}
	case <-ctx.Done():
		t.Fatal("trash blocked the global processing queue")
	}
	resume()
	select {
	case err := <-claimed:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("claim was not cancelled and joined")
	}
	select {
	case code := <-trashed:
		if code != 0 {
			t.Fatal(code)
		}
	case <-ctx.Done():
		t.Fatal("trash failed to finish")
	}
	if p, err := s.Store.processing(d.ID); err != nil || p.Status != "queued" {
		t.Fatal(p, err)
	}
}

func TestReimportRestoresFromTrash(t *testing.T) {
	s := testServer(t)
	d := organizationDoc(t, s)
	request(t, s, "POST", "/api/documents/"+d.ID+"/trash", nil)
	w := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	got, _ := s.Store.Document(d.ID)
	if got.DeletedAt != "" {
		t.Fatal("reimport left the document in the trash")
	}
}
func TestEmptyTrashPurgesAllDocuments(t *testing.T) {
	s := testServer(t)
	book := organizationDoc(t, s)
	w := upload(t, s, "paper.pdf", testPDF(2))
	var paper Document
	_ = json.Unmarshal(w.Body.Bytes(), &paper)
	for _, id := range []string{book.ID, paper.ID} {
		if w := request(t, s, "POST", "/api/documents/"+id+"/trash", nil); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	w = request(t, s, "DELETE", "/api/trash", nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"removed":2`) {
		t.Fatal(w.Body.String())
	}
	if _, err := s.Store.Document(paper.ID); err == nil {
		t.Fatal("paper not purged")
	}
	if _, err := os.Stat(s.Store.File(paper)); !os.IsNotExist(err) {
		t.Fatal("paper file kept")
	}
	if _, err := s.Store.Document(book.ID); err == nil {
		t.Fatal("second document not purged")
	}
	if len(listTrash(t, s)) != 0 {
		t.Fatal("purged document still in trash")
	}
}
func TestRestoreRequeuesWorkLeftRunning(t *testing.T) {
	s := testServer(t)
	d := paperDoc(t, s, sample(t, "reading-notes.pdf"))
	request(t, s, "POST", "/api/documents/"+d.ID+"/trash", nil)
	p, _ := s.Store.processing(d.ID)
	p.Status = "running"
	_ = s.Store.saveProcessing(p)
	if w := request(t, s, "POST", "/api/documents/"+d.ID+"/restore", nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	deadline := time.Now().Add(time.Second)
	for {
		got, _ := s.Store.processing(d.ID)
		if got.Status == "queued" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("restore left %+v", got)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
