import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validOffice, validatedDocumentSize } from "../lib/documentValidation";
for (const ext of ["docx","xlsx"] as const) {
  for (const variant of ["valid","traversal","macro","entity","wrong-part","bad-crc"]) {
    const data=readFileSync(join(tmpdir(),"riviera-document-fixtures",ext+"-"+variant+"."+ext));
    assert.equal(validOffice(data,ext),variant==="valid",ext+" "+variant);
    const mime=ext==="docx"?"application/vnd.openxmlformats-officedocument.wordprocessingml.document":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    assert.equal(validatedDocumentSize("data:"+mime+";base64,"+data.toString("base64"),ext),variant==="valid"?data.length:false);
  }
}
assert.equal(validatedDocumentSize("data:text/html;base64,PGh0bWw+","pdf"),false);
assert.equal(validatedDocumentSize(undefined,"other"),null);
console.log("PASS: OOXML ZIP structure, CRC, required parts, forbidden macros, traversal and XML entities");
