/**
 * Subtitle formatting for speech-to-text captions.
 *
 * faster-whisper returns segments with start/end seconds and text. The Video
 * applet needs a file the editing tools and players actually read, so this turns
 * those segments into SRT or WebVTT. Pure, so the numbering, the millisecond
 * truncation and the overlap handling are testable without a model or a video.
 */

const clamp = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

/** 1.5 s -> 00:00:01,500 (SRT) or 00:00:01.500 (VTT). */
export function formatTimestamp(seconds, style = "srt") {
  const total = Math.max(0, clamp(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  const millis = Math.round((total - Math.floor(total)) * 1000);
  // Rounding can push 999.6 ms to 1000; carry it so a cue never reads :1000.
  const carry = millis === 1000 ? 1 : 0;
  const finalSeconds = (secs + carry) % 60;
  const finalMinutes = (minutes + (secs + carry >= 60 ? 1 : 0)) % 60;
  const finalHours = hours + (minutes + (secs + carry >= 60 ? 1 : 0) >= 60 ? 1 : 0);
  const pad = (value, size = 2) => String(value).padStart(size, "0");
  const separator = style === "vtt" ? "." : ",";
  return `${pad(finalHours)}:${pad(finalMinutes)}:${pad(finalSeconds)}${separator}${pad(carry ? 0 : millis, 3)}`;
}

/** Keep the segments that carry text, in time order, with overlaps trimmed. */
export function normaliseSegments(segments) {
  const cleaned = (segments || [])
    .map((segment) => ({
      start: Math.max(0, clamp(segment?.start)),
      end: Math.max(0, clamp(segment?.end, clamp(segment?.start))),
      text: String(segment?.text || "").replace(/\s+/g, " ").trim(),
    }))
    .filter((segment) => segment.text.length > 0)
    .sort((a, b) => a.start - b.start);

  return cleaned.map((segment, index) => {
    const next = cleaned[index + 1];
    // A decoder can report the same end as the next start; keep them disjoint so
    // players do not flash two subtitles at once.
    const end = next && segment.end > next.start ? next.start : Math.max(segment.end, segment.start + 0.2);
    return { ...segment, end };
  });
}

export function segmentsToSrt(segments) {
  const rows = normaliseSegments(segments);
  if (!rows.length) return "";
  return rows
    .map((row, index) =>
      [
        String(index + 1),
        `${formatTimestamp(row.start, "srt")} --> ${formatTimestamp(row.end, "srt")}`,
        row.text,
      ].join("\n"),
    )
    .join("\n\n")
    .concat("\n");
}

export function segmentsToVtt(segments) {
  const rows = normaliseSegments(segments);
  const header = "WEBVTT\n\n";
  if (!rows.length) return header;
  return (
    header +
    rows
      .map((row) => `${formatTimestamp(row.start, "vtt")} --> ${formatTimestamp(row.end, "vtt")}\n${row.text}`)
      .join("\n\n")
      .concat("\n")
  );
}

export function captionsFor(segments, format = "srt") {
  return String(format).toLowerCase() === "vtt" ? segmentsToVtt(segments) : segmentsToSrt(segments);
}
