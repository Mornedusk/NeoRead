import { readingTone, tone } from "../tone";
import type { Document, Processing } from "@neoread/core";

import { BookCoverImage } from "../book-cover";
import { CoverProcessing, conversionActive } from "../ProcessingStatus";

import { PaperProcessing } from "./PaperProcessing";

/** One of the four drawn cover colours, stable for a paper. */
const coverTone = (id: string) =>
  [...id].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 4;

export function PaperCard({
  doc,
  job,
  title,
  translationLine,
  authorLine,
  percent,
  onSettings,
}: {
  doc: Document;
  job?: Processing;
  title: React.ReactNode;
  translationLine: React.ReactNode;
  authorLine: React.ReactNode;
  percent: number;
  onSettings: () => void;
}) {
  return (
    <>
      <div className="book-cover-frame paper-cover-frame">
        <div
          className={`book-cover paper-card-cover cover-${coverTone(doc.id)}`}
        >
          <BookCoverImage doc={doc} />
          <div className="cover-title">{doc.title}</div>
        </div>
        {job && (
          <div data-row-action>
            {job.manualTranslation &&
            !conversionActive(job) &&
            !job.enabled &&
            job.phase !== "learning" ? (
              <span className="cover-analyze">
                <PaperProcessing job={job} />
              </span>
            ) : (
              <CoverProcessing
                job={job}
                learningName="解析"
                onSettings={onSettings}
              />
            )}
          </div>
        )}
      </div>
      <div className="paper-card-titles">
        {title}
        {translationLine}
      </div>
      {authorLine}
      <div
        className="book-progress"
        {...tone(readingTone[doc.readingStatus])}
        role="progressbar"
        aria-label="阅读进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div style={{ width: `${percent}%` }} />
      </div>
      <p className="book-status">
        <span
          {...tone(doc.readingStatus === "done" ? readingTone.done : undefined)}
          className="tone-ink"
        >
          {doc.percentage > 0
            ? `已读 ${percent}%`
            : doc.readingStatus === "done"
              ? "已读"
              : "还未开始阅读"}
        </span>
        <span>{(doc.size / 1024 / 1024).toFixed(1)} MB</span>
      </p>
    </>
  );
}
