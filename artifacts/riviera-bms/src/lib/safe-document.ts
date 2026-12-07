const allowed = new Set(["application/pdf","image/jpeg","image/png","application/msword","application/vnd.ms-excel","application/vnd.openxmlformats-officedocument.wordprocessingml.document","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]);
function decode(value: unknown): Blob | null {
  if (typeof value !== "string") return null;
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m || !allowed.has(m[1]) || m[2].length > 24_000_000) return null;
  try {
    const raw = atob(m[2]);
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    const signatures: Record<string,string> = {
      "application/pdf":"255044462d","image/jpeg":"ffd8ff","image/png":"89504e470d0a1a0a",
      "application/msword":"d0cf11e0a1b11ae1","application/vnd.ms-excel":"d0cf11e0a1b11ae1",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":"504b0304",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":"504b0304",
    };
    const prefix=Array.from(bytes.slice(0,8),b=>b.toString(16).padStart(2,"0")).join("");
    if(!prefix.startsWith(signatures[m[1]])) return null;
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
  if (download || !["application/pdf","image/jpeg","image/png"].includes(blob.type)) {
    const ext:Record<string,string>={"application/pdf":"pdf","image/jpeg":"jpg","image/png":"png","application/msword":"doc","application/vnd.ms-excel":"xls","application/vnd.openxmlformats-officedocument.wordprocessingml.document":"docx","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":"xlsx"};
    const clean=(String(name||"attachment").replace(/[\\/\x00-\x1f\x7f]/g,"_").trim().slice(0,200)||"attachment");
    a.download=clean.toLowerCase().endsWith("."+ext[blob.type])?clean:clean+"."+ext[blob.type];
  }
  else a.target = "_blank";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
