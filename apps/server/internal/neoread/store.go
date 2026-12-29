package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type Document struct {
	Category             string   `json:"category"`
	CategorySource       string   `json:"categorySource"`
	ClassificationStatus string   `json:"classificationStatus"`
	ClassificationError  string   `json:"classificationError"`
	Tags                 []string `json:"tags"`
	// Folders are the paper library's categories; "a/b" is nested in "a".
	Folders           []string      `json:"folders"`
	ByChapter         bool          `json:"byChapter,omitempty"`
	DeletedAt         string        `json:"deletedAt,omitempty"`
	Metadata          PaperMetadata `json:"metadata"`
	ReadingStatus     string        `json:"readingStatus"`
	NoteCount         int           `json:"noteCount"`
	HighlightCount    int           `json:"highlightCount"`
	OpenQuestionCount int           `json:"openQuestionCount"`
	AttachmentCount   int           `json:"attachmentCount"`
	// Related lists documents the user linked to this one, in both directions.
	Related      []string        `json:"related"`
	ID           string          `json:"id"`
	Type         string          `json:"type"`
	Title        string          `json:"title"`
	Author       string          `json:"author"`
	Size         int64           `json:"size"`
	CreatedAt    string          `json:"createdAt"`
	LastOpenedAt string          `json:"lastOpenedAt"`
	Favorite     bool            `json:"favorite"`
	Progress     json.RawMessage `json:"progress,omitempty"`
	Percentage   float64         `json:"percentage"`
}
type Annotation struct {
	ID         string          `json:"id"`
	DocumentID string          `json:"documentId"`
	Kind       string          `json:"kind"`
	Location   json.RawMessage `json:"location"`
	Quote      string          `json:"quote"`
	Note       string          `json:"note"`
	Color      string          `json:"color"`
	CreatedAt  string          `json:"createdAt"`
	// AnswerID links a question to the chat message that answers it.
	AnswerID string `json:"answerId,omitempty"`
	Resolved bool   `json:"resolved,omitempty"`
	// Tags are the reader's own labels for filtering annotations.
	Tags []string `json:"tags,omitempty"`
}
type Message struct {
	Skill           string             `json:"skill,omitempty"`
	Tools           []ToolActivity     `json:"tools,omitempty"`
	WorkTimeline    []WorkTimelinePart `json:"workTimeline,omitempty"`
	WebSources      []WebSource        `json:"webSources,omitempty"`
	SessionID       string             `json:"sessionId,omitempty"`
	Reasoning       string             `json:"reasoning,omitempty"`
	ReadingLocation json.RawMessage    `json:"readingLocation,omitempty"`
	Attachments     []ImageAttachment  `json:"attachments,omitempty"`
	Context         string             `json:"context,omitempty"`
	References      json.RawMessage    `json:"references,omitempty"`
	ID              string             `json:"id"`
	DocumentID      string             `json:"documentId"`
	Role            string             `json:"role"`
	Content         string             `json:"content"`
	CreatedAt       string             `json:"createdAt"`
}
type Store struct {
	processingLocks documentLocks
	glossaryFlights sync.Map // document and policy -> completion channel
	telemetryMu     sync.RWMutex
	telemetry       map[string]*processingTelemetry
	DB              *storeDB
	Root            string
}

// Queries use independent WAL snapshots. Transactions and Exec stay on the
// single writer. Statements with RETURNING must explicitly use writer().
type storeDB struct {
	*sql.DB
	readers *sql.DB
}

func (db *storeDB) writer() *sql.DB { return db.DB }
func (db *storeDB) Query(q string, args ...any) (*sql.Rows, error) {
	return db.readers.Query(q, args...)
}
func (db *storeDB) QueryRow(q string, args ...any) *sql.Row { return db.readers.QueryRow(q, args...) }
func (db *storeDB) QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error) {
	return db.readers.QueryContext(ctx, q, args...)
}
func (db *storeDB) QueryRowContext(ctx context.Context, q string, args ...any) *sql.Row {
	return db.readers.QueryRowContext(ctx, q, args...)
}
func (db *storeDB) Close() error {
	if db.readers == db.DB {
		return db.DB.Close()
	}
	return errors.Join(db.readers.Close(), db.DB.Close())
}
func (s *Store) Close() error { return s.DB.Close() }

func OpenStore(root string) (*Store, error) { return openStore(root, nil) }
func openStore(root string, progress func(int)) (*Store, error) {
	path := root
	if root != ":memory:" {
		path = filepath.Join(root, "neoread.sqlite")
		for _, dir := range []string{"papers", "attachments", "cache", "ai-work"} {
			if err := os.MkdirAll(filepath.Join(root, dir), 0700); err != nil {
				return nil, err
			}
		}
	}
	// Connection-local pragmas must also apply when database/sql replaces a connection.
	const options = "?_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(ON)&_pragma=cache_size(-64000)&_pragma=temp_store(MEMORY)&_pragma=mmap_size(268435456)"
	db, err := sql.Open("sqlite", path+options)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY,type TEXT NOT NULL,title TEXT NOT NULL,author TEXT NOT NULL,size INTEGER NOT NULL,created_at TEXT NOT NULL,last_opened_at TEXT NOT NULL,favorite INTEGER NOT NULL DEFAULT 0,progress TEXT,percentage REAL NOT NULL DEFAULT 0);
 DROP TABLE IF EXISTS document_integrity;
 CREATE TABLE IF NOT EXISTS document_navigation(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,revision INTEGER NOT NULL,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS annotations(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,body TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS document_processing(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,phase TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS translation_glossaries(
   document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
   locale TEXT NOT NULL,
   policy_key TEXT NOT NULL,
   revision INTEGER NOT NULL,
   body TEXT NOT NULL,
   updated_at TEXT NOT NULL,
   PRIMARY KEY(document_id,locale,policy_key)
 );
 CREATE TABLE IF NOT EXISTS translations(document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,block_id TEXT NOT NULL,source_hash TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL,priority INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(document_id,block_id,source_hash));
 CREATE TABLE IF NOT EXISTS translation_previous(document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,block_id TEXT NOT NULL,source_hash TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(document_id,block_id,source_hash));
 CREATE TABLE IF NOT EXISTS annotation_recovery(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,checked INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS translation_restarts(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,options TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS processing_usage(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_usage_coverage(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,history_complete INTEGER NOT NULL);
 INSERT OR IGNORE INTO chat_usage_coverage(document_id,history_complete) SELECT id,NOT EXISTS(SELECT 1 FROM messages WHERE document_id=documents.id) FROM documents;
 CREATE TABLE IF NOT EXISTS processing_intervals(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,stage TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT);
 CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS journal_rank_cache(name TEXT NOT NULL,key_hash TEXT NOT NULL,body TEXT NOT NULL,checked_at TEXT NOT NULL,PRIMARY KEY(name,key_hash));
 CREATE TABLE IF NOT EXISTS document_notes(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,body TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS document_relations(a TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,b TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,created_at TEXT NOT NULL,PRIMARY KEY(a,b),CHECK(a<b));
 CREATE TABLE IF NOT EXISTS paper_attachments(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,kind TEXT NOT NULL CHECK(kind IN ('file','link')),title TEXT NOT NULL,filename TEXT NOT NULL DEFAULT '',media_type TEXT NOT NULL DEFAULT '',size INTEGER NOT NULL DEFAULT 0,sha256 TEXT NOT NULL DEFAULT '',url TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL);
 CREATE UNIQUE INDEX IF NOT EXISTS paper_attachment_file ON paper_attachments(document_id,sha256) WHERE kind='file';
 CREATE UNIQUE INDEX IF NOT EXISTS paper_attachment_link ON paper_attachments(document_id,url) WHERE kind='link';
 CREATE INDEX IF NOT EXISTS paper_attachment_hash ON paper_attachments(sha256) WHERE kind='file';
 CREATE INDEX IF NOT EXISTS paper_attachment_owner ON paper_attachments(document_id);
 CREATE INDEX IF NOT EXISTS document_relations_b ON document_relations(b);
 CREATE TABLE IF NOT EXISTS document_corpora(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,fingerprint TEXT NOT NULL,revision TEXT NOT NULL,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS document_corpus_jobs(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,status TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS book_layout_jobs(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,status TEXT NOT NULL,pages_done INTEGER NOT NULL DEFAULT 0,pages_total INTEGER NOT NULL DEFAULT 0,priority TEXT NOT NULL DEFAULT '');
 CREATE VIRTUAL TABLE IF NOT EXISTS document_passages_fts USING fts5(document_id UNINDEXED,revision UNINDEXED,block_id UNINDEXED,content,tokenize='unicode61');
 CREATE TABLE IF NOT EXISTS chat_sessions(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,title TEXT NOT NULL,provider TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_workspaces(session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,directory TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_workspace_registry(id TEXT PRIMARY KEY,directory TEXT NOT NULL UNIQUE);
 INSERT OR IGNORE INTO chat_workspace_registry(id,directory) SELECT lower(hex(randomblob(16))),directory FROM chat_workspaces WHERE directory NOT IN (SELECT directory FROM chat_workspace_registry) GROUP BY directory;
 CREATE INDEX IF NOT EXISTS chat_sessions_document ON chat_sessions(document_id);
 CREATE INDEX IF NOT EXISTS messages_session ON messages(document_id,json_extract(body,'$.sessionId'));
 CREATE TABLE IF NOT EXISTS chat_runs(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,body TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS chat_runs_session ON chat_runs(session_id);
 CREATE TABLE IF NOT EXISTS chat_agent_runs(id TEXT PRIMARY KEY,document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,body TEXT NOT NULL);`)
	if err != nil {
		db.Close()
		return nil, err
	}
	store := &Store{DB: &storeDB{db, db}, Root: root}
	if err = store.installNoteImageSchema(); err != nil {
		db.Close()
		return nil, err
	}
	if err = store.migrateOrganization(); err != nil {
		db.Close()
		return nil, err
	}
	// deleted_at is installed by migrateOrganization. The ordering columns keep
	// both document listing and FIFO claims free of temporary sort tables.
	for _, name := range []string{"conversion_page", "layout_order", "ocr_required"} {
		var exists bool
		if err = db.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('translations') WHERE name=?)", name).Scan(&exists); err == nil && !exists {
			_, err = db.Exec("ALTER TABLE translations ADD COLUMN " + name + " INTEGER")
		}
		if err != nil {
			db.Close()
			return nil, err
		}
	}
	if _, err = db.Exec(`
 CREATE INDEX IF NOT EXISTS documents_recent ON documents(deleted_at,last_opened_at DESC,created_at DESC);
 CREATE INDEX IF NOT EXISTS annotations_document ON annotations(document_id);
 CREATE INDEX IF NOT EXISTS translations_document_status ON translations(document_id,status);
 DROP INDEX IF EXISTS translations_queue;
 CREATE INDEX IF NOT EXISTS conversion_queue ON translations(priority,document_id,conversion_page,layout_order) WHERE status='pending' AND conversion_page IS NOT NULL;
 CREATE INDEX IF NOT EXISTS conversion_dependencies ON translations(ocr_required,status,document_id,conversion_page,layout_order) WHERE ocr_required=1;
 CREATE INDEX IF NOT EXISTS processing_queue ON document_processing(status,phase);
 CREATE INDEX IF NOT EXISTS processing_usage_document ON processing_usage(document_id);
 CREATE INDEX IF NOT EXISTS processing_intervals_document ON processing_intervals(document_id);
 CREATE INDEX IF NOT EXISTS chat_agent_runs_document ON chat_agent_runs(document_id);`); err != nil {
		db.Close()
		return nil, err
	}
	// A process restart cannot resume an in-flight provider call. Preserve the
	// transcript; the UI may explicitly retry the unanswered question.
	if _, err = db.Exec(`UPDATE chat_runs SET body=json_set(body,'$.status',CASE WHEN EXISTS(SELECT 1 FROM messages m WHERE m.document_id=json_extract(chat_runs.body,'$.documentId') AND json_extract(m.body,'$.sessionId')=chat_runs.session_id AND m.rowid>(SELECT rowid FROM messages WHERE id=json_extract(chat_runs.body,'$.userMessageId')) AND json_extract(m.body,'$.role')='assistant') THEN 'completed' ELSE 'interrupted' END,'$.error','应用已重启，请同步会话记录') WHERE json_extract(body,'$.status')='running'`); err != nil {
		db.Close()
		return nil, err
	}
	if err = store.migrateBlockTranslations(progress); err != nil {
		db.Close()
		return nil, err
	}
	if path != ":memory:" {
		if err := store.DB.openReaders(path + options + "&_pragma=query_only(ON)"); err != nil {
			return nil, err
		}
	}
	return store, nil
}

// sql.Open is lazy. Verify the read path before exposing a writable store.
func (db *storeDB) openReaders(dsn string) error {
	readers, err := sql.Open("sqlite", dsn)
	if err != nil {
		return errors.Join(err, db.Close())
	}
	db.readers = readers
	readers.SetMaxOpenConns(8)
	readers.SetMaxIdleConns(4)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err = readers.PingContext(ctx); err != nil {
		return errors.Join(err, db.Close())
	}
	return nil
}
func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

const documentColumns = `id,type,title,author,size,created_at,last_opened_at,favorite,COALESCE(progress,''),percentage,category,category_source,classification_status,classification_error,tags,folders,by_chapter,deleted_at,metadata,reading_status,` +
	`(SELECT json_array(
 count(*) FILTER (WHERE json_extract(body,'$.kind')='note'),
 count(*) FILTER (WHERE json_extract(body,'$.kind') IN ('highlight','underline')),
 count(*) FILTER (WHERE json_extract(body,'$.kind')='question' AND COALESCE(json_extract(body,'$.answerId'),'')='' AND NOT COALESCE(json_extract(body,'$.resolved'),0))
 ) FROM annotations WHERE document_id=documents.id),` +
	`(SELECT json_group_array(CASE WHEN r.a=documents.id THEN r.b ELSE r.a END) FROM document_relations r WHERE r.a=documents.id OR r.b=documents.id),` +
	`(SELECT count(*) FROM paper_attachments a WHERE a.document_id=documents.id)`

type rowScanner interface{ Scan(...any) error }

func scanDocument(row rowScanner) (Document, error) {
	var d Document
	var progress, tags, folders, metadata, related, counts string
	err := row.Scan(&d.ID, &d.Type, &d.Title, &d.Author, &d.Size, &d.CreatedAt, &d.LastOpenedAt, &d.Favorite, &progress, &d.Percentage, &d.Category, &d.CategorySource, &d.ClassificationStatus, &d.ClassificationError, &tags, &folders, &d.ByChapter, &d.DeletedAt, &metadata, &d.ReadingStatus, &counts, &related, &d.AttachmentCount)
	if err == nil {
		var totals [3]int
		err = json.Unmarshal([]byte(counts), &totals)
		d.NoteCount, d.HighlightCount, d.OpenQuestionCount = totals[0], totals[1], totals[2]
	}
	if err == nil {
		err = json.Unmarshal([]byte(tags), &d.Tags)
	}
	if err == nil {
		err = json.Unmarshal([]byte(folders), &d.Folders)
	}
	if err == nil {
		err = json.Unmarshal([]byte(related), &d.Related)
	}
	if err == nil {
		err = json.Unmarshal([]byte(metadata), &d.Metadata)
	}
	if progress != "" {
		d.Progress = json.RawMessage(progress)
	}
	return d, err
}

const listDocumentsSQL = `SELECT ` + documentColumns + ` FROM documents WHERE type='pdf' AND deleted_at='' ORDER BY last_opened_at DESC,created_at DESC`

func (s *Store) Documents() ([]Document, error) {
	rows, err := s.DB.Query(listDocumentsSQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	docs := []Document{}
	for rows.Next() {
		d, err := scanDocument(rows)
		if err != nil {
			return nil, err
		}
		docs = append(docs, d)
	}
	return docs, rows.Err()
}

// ActiveDocument is the admission boundary for new work. Document also
// includes trashed PDFs so that restore and cleanup can still locate them.
func (s *Store) ActiveDocument(id string) (Document, error) {
	return scanDocument(s.DB.QueryRow(`SELECT `+documentColumns+` FROM documents WHERE type='pdf' AND deleted_at='' AND id=?`, id))
}
func (s *Store) Document(id string) (Document, error) {
	return scanDocument(s.DB.QueryRow(`SELECT `+documentColumns+` FROM documents WHERE type='pdf' AND id=?`, id))
}
func (s *Store) File(d Document) string {
	return filepath.Join(s.Root, "papers", d.ID+".pdf")
}
