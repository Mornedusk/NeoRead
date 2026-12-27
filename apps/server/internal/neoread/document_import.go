package neoread

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func (s *libraryService) importDocument(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxImportBytes+(1<<20))
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		fail(w, 400, "文件超过 512 MB 或上传无效")
		return
	}
	defer r.MultipartForm.RemoveAll()
	file, header, err := r.FormFile("file")
	if err != nil {
		fail(w, 400, "请选择 PDF")
		return
	}
	defer file.Close()
	kind := strings.TrimPrefix(strings.ToLower(filepath.Ext(header.Filename)), ".")
	if kind != "pdf" {
		fail(w, 400, "仅支持 PDF")
		return
	}
	temp, err := os.CreateTemp(s.Store.Root, "import-*")
	if err != nil {
		fail(w, 500, "无法保存文件")
		return
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	if _, err = io.Copy(temp, file); err != nil {
		fail(w, 400, "上传未完成")
		return
	}
	if err = temp.Close(); err != nil {
		fail(w, 500, "保存失败")
		return
	}
	d, status, err := s.importFileToCategory(r.Context(), temp.Name(), header.Filename, r.FormValue("folder"), r.FormValue("smartCategory"))
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	respond(w, status, d)
}

type documentImportFailure struct{ message, phase, reason string }

func (e documentImportFailure) Error() string { return e.message }

// importFile moves a completed temporary file into the library.
func (s *libraryService) importFile(ctx context.Context, temp, filename string) (Document, int, error) {
	return s.importFileToCategory(ctx, temp, filename, "", "")
}

func (s *libraryService) importFileToCategory(ctx context.Context, temp, filename string, folder, smartCategory string) (Document, int, error) {
	s.importMu.Lock()
	defer s.importMu.Unlock()
	kind := strings.TrimPrefix(strings.ToLower(filepath.Ext(filename)), ".")
	failure := func(status int, phase, reason, message string) (Document, int, error) {
		return Document{}, status, documentImportFailure{message, phase, reason}
	}
	if kind != "pdf" {
		return failure(400, "validate", "unsupported_document_type", "仅支持 PDF")
	}
	if err := ctx.Err(); err != nil {
		return Document{}, http.StatusRequestTimeout, err
	}
	tags, categoryErr := s.importCategoryTags(folder, smartCategory)
	if categoryErr != nil {
		return failure(400, "validate", "invalid_category", categoryErr.Error())
	}
	f, err := os.Open(temp)
	if err != nil {
		return failure(500, "validate", "staged_open_failed", "无法验证文件")
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return failure(500, "validate", "staged_stat_failed", "无法验证文件大小")
	}
	if info.Size() > maxImportBytes {
		f.Close()
		return failure(400, "validate", "file_too_large", "文件超过 512 MB")
	}
	head := make([]byte, 5)
	if _, err = f.ReadAt(head, 0); err != nil || string(head) != "%PDF-" {
		f.Close()
		return failure(400, "validate", "invalid_pdf", "文件不是有效的 PDF")
	}
	hash := sha256.New()
	size, err := io.Copy(hash, f)
	f.Close()
	if err != nil {
		return failure(500, "validate", "staged_hash_read_failed", "无法验证文件")
	}
	docID := hex.EncodeToString(hash.Sum(nil))[:32]
	if d, e := s.Store.Document(docID); e == nil {
		// Importing a file again brings it back from the trash.
		if d, err = s.restore(docID); err != nil {
			return failure(500, "restore", "document_restore_failed", "无法恢复回收站中的文档")
		}
		if err = s.Store.enqueueDocument(d); err != nil {
			return failure(500, "restore", "existing_job_queue_failed", "无法创建解析任务")
		}
		return d, 200, nil
	} else if !errors.Is(e, sql.ErrNoRows) {
		return failure(500, "lookup", "existing_document_lookup_failed", "无法核对文献库中的已有文档")
	}
	pages, _ := pdfPageCount(temp)
	d := Document{ID: docID, Type: kind, Title: strings.TrimSuffix(filepath.Base(filename), filepath.Ext(filename)), Size: size, CreatedAt: now(), LastOpenedAt: "", ByChapter: pages > chapterPageThreshold}
	d.Category, d.CategorySource, d.ClassificationStatus, d.Tags, d.Folders = "paper", "manual", "done", tags, []string{}
	if folder != "" {
		d.Folders = []string{folder}
	}
	metadata := `{"lookup":"pending"}`
	dest := s.Store.File(d)
	if err = os.Rename(temp, dest); err != nil {
		return failure(500, "save_original", "original_rename_failed", "无法保存原文件")
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		_ = os.Remove(dest)
		return failure(500, "persist", "transaction_begin_failed", "无法写入文献库")
	}
	defer tx.Rollback()
	folders, _ := json.Marshal(d.Folders)
	tagJSON, _ := json.Marshal(d.Tags)
	persistReason := "document_insert_failed"
	_, err = tx.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,category,category_source,classification_status,by_chapter,metadata,folders,tags) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", d.ID, d.Type, d.Title, d.Author, d.Size, d.CreatedAt, d.LastOpenedAt, d.Category, d.CategorySource, d.ClassificationStatus, d.ByChapter, metadata, string(folders), string(tagJSON))
	if err == nil {
		persistReason = "processing_job_write_failed"
		var settings string
		_ = tx.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&settings)
		p := initialDocumentProcessing(d, settings)
		b, _ := json.Marshal(p)
		_, err = tx.Exec("INSERT INTO document_processing(document_id,phase,status,body) VALUES(?,?,?,?)", d.ID, p.Phase, p.Status, b)
	}
	if err == nil {
		persistReason = "corpus_job_write_failed"
		_, err = tx.Exec("INSERT INTO document_corpus_jobs(document_id,status) VALUES(?,'queued')", d.ID)
	}
	if err == nil {
		persistReason = "transaction_commit_failed"
		err = tx.Commit()
	}
	if err != nil {
		_ = os.Remove(dest)
		return failure(500, "persist", persistReason, "文献库保存失败")
	}
	s.sealOriginal(dest)
	if saved, e := s.Store.Document(d.ID); e == nil {
		d = saved
	}
	return d, 201, nil
}
