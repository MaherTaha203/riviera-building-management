const allowed = new Set(["application/pdf","image/jpeg","image/png","application/msword","application/vnd.ms-excel","application/vnd.openxmlformats-officedocument.wordprocessingml.document","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]);
function decode(value: unknown): Blob | null {
  if (typeof value !== "string") return null;
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m || !allowed.has(m[1]) || m[2].length > 24_000_000) return null;
  try {
    const raw = atob(m[2]);
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    return new Blob([bytes], {type:m[1]});
  } catch { return null; }
}
export function openStoredDocument(value: unknown, name: string, download = false): boolean {
  const blob = decode(value);
  if (!blob) return false;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener noreferrer";
  if (download || !["application/pdf","image/jpeg","image/png"].includes(blob.type)) a.download = name || "attachment";
  else a.target = "_blank";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
