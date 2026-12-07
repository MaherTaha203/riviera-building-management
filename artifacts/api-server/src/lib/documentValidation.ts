import { inflateRawSync } from "node:zlib";

const mime: Record<string,string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  doc: "application/msword", xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const MAX_RAW = 18_000_000;
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const hasType = (type:string) => Object.prototype.hasOwnProperty.call(mime,type);
const crcTable = Array.from({length:256}, (_, i) => {
  let c=i; for(let k=0;k<8;k++) c=(c & 1) ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
  return c >>> 0;
});
function crc32(data: Buffer): number {
  let c=0xffffffff;
  for(const b of data) c=(crcTable[(c ^ b) & 255] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Bounded OOXML ZIP checks. No filesystem extraction, XML entity expansion,
 * network requests or execution. Reject unsupported, encrypted, multi-disk and
 * ZIP64 containers, traversal, duplicates, excessive expansion and macro parts.
 * This is structural validation, not a malware scanner or full Office parser.
 */
export function validOffice(data: Buffer, type: "docx"|"xlsx"): boolean {
  try {
    let end=-1;
    for(let i=data.length-22;i>=Math.max(0,data.length-65557);i--) {
      if(data.readUInt32LE(i)===0x06054b50 && i+22+data.readUInt16LE(i+20)===data.length){end=i;break;}
    }
    if(end<0 || data.readUInt16LE(end+4)!==0 || data.readUInt16LE(end+6)!==0) return false;
    const count=data.readUInt16LE(end+10), size=data.readUInt32LE(end+12), offset=data.readUInt32LE(end+16);
    if(count===0 || count>MAX_ENTRIES || count!==data.readUInt16LE(end+8) || offset+size!==end) return false;
    let cursor=offset, expanded=0;
    const names=new Set<string>(), ranges: [number,number][]=[];
    let contentTypes="", required=false;
    for(let i=0;i<count;i++){
      if(cursor+46>end || data.readUInt32LE(cursor)!==0x02014b50) return false;
      const flags=data.readUInt16LE(cursor+8), method=data.readUInt16LE(cursor+10), crc=data.readUInt32LE(cursor+16);
      const compressed=data.readUInt32LE(cursor+20), uncompressed=data.readUInt32LE(cursor+24);
      const nl=data.readUInt16LE(cursor+28), extra=data.readUInt16LE(cursor+30), comment=data.readUInt16LE(cursor+32);
      const local=data.readUInt32LE(cursor+42), next=cursor+46+nl+extra+comment;
      if(next>end || !nl || (flags & 0x2041)!==0 || ![0,8].includes(method) || data.readUInt16LE(cursor+34)!==0) return false;
      const nameBytes=data.subarray(cursor+46,cursor+46+nl), name=nameBytes.toString("utf8");
      if(!name || name.includes("\ufffd") || /[\x00-\x1f\x7f\\]/.test(name) || name.startsWith("/") || /^[a-z]:/i.test(name) || name.split("/").some(part=>part===".." || part===".") || names.has(name)) return false;
      if(/(^|\/)vbaProject\.bin$/i.test(name) || /(^|\/)vbaData\.xml$/i.test(name)) return false;
      names.add(name);
      if(local+30>offset || data.readUInt32LE(local)!==0x04034b50 || data.readUInt16LE(local+6)!==flags || data.readUInt16LE(local+8)!==method) return false;
      const lnl=data.readUInt16LE(local+26), lextra=data.readUInt16LE(local+28);
      const start=local+30+lnl+lextra, stop=start+compressed;
      if(start>offset || stop>offset || !data.subarray(local+30,local+30+lnl).equals(nameBytes)) return false;
      if(!(flags & 8) && (data.readUInt32LE(local+14)!==crc || data.readUInt32LE(local+18)!==compressed || data.readUInt32LE(local+22)!==uncompressed)) return false;
      expanded+=uncompressed;
      if(expanded>MAX_EXPANDED || (method===0 && compressed!==uncompressed)) return false;
      const decoded=method===0 ? data.subarray(start,stop) : inflateRawSync(data.subarray(start,stop), {maxOutputLength: Math.max(1,uncompressed)});
      if(decoded.length!==uncompressed || crc32(decoded)!==crc) return false;
      if(/\.xml$|\.rels$/i.test(name) && /<!DOCTYPE|<!ENTITY/i.test(decoded.toString("utf8").replace(/\0/g,""))) return false;
      if(name==="[Content_Types].xml") {
        if(decoded.length>1024*1024) return false;
        contentTypes=decoded.toString("utf8");
      }
      if(name===(type==="docx"?"word/document.xml":"xl/workbook.xml")) required=decoded.length>0;
      ranges.push([local,stop]);
      cursor=next;
    }
    ranges.sort((a,b)=>a[0]-b[0]);
    if(ranges.some((r,i)=>i>0 && r[0]<ranges[i-1][1])) return false;
    const contentType=type==="docx"?"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
    return cursor===end && required && names.has("_rels/.rels") && contentTypes.includes(contentType) && !/macroEnabled|vbaProject/i.test(contentTypes);
  } catch { return false; }
}

/** Actual decoded length, null for metadata-only, or false for invalid. */
export function validatedDocumentSize(fileUrl: unknown, fileType: unknown): number | null | false {
  if(typeof fileType!=="string") return false;
  const type=fileType.toLowerCase();
  if(fileUrl==null || fileUrl==="") return (hasType(type)||type==="other")?null:false;
  if(typeof fileUrl!=="string" || !hasType(type)) return false;
  const match=/^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(fileUrl);
  if(!match || match[1]!==mime[type] || match[2].length>24_000_000 || match[2].length%4!==0) return false;
  const data=Buffer.from(match[2],"base64");
  if(!data.length || data.length>MAX_RAW || data.toString("base64")!==match[2]) return false;
  const starts=(hex:string)=>data.subarray(0,hex.length/2).equals(Buffer.from(hex,"hex"));
  let valid=false;
  switch(type){
    case "pdf": valid=starts("255044462d"); break;
    case "jpg": case "jpeg": valid=starts("ffd8ff"); break;
    case "png": valid=starts("89504e470d0a1a0a"); break;
    case "doc": case "xls": valid=starts("d0cf11e0a1b11ae1"); break;
    case "docx": case "xlsx": valid=starts("504b0304") && validOffice(data,type); break;
  }
  return valid?data.length:false;
}
