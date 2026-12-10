#!/usr/bin/env node
import crypto from "node:crypto";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { googleAccessToken } from "../services/batch-pdf/provider-auth.js";

function required(name){const value=process.env[name];if(!value)throw new Error(name+" is required.");return value;}
function baseUrl(){const url=new URL(required("JARVIS_API_URL"));if(url.protocol!=="https:"&&!["localhost","127.0.0.1"].includes(url.hostname))throw new Error("JARVIS_API_URL must use HTTPS outside localhost.");return url.toString().replace(/\/$/,"");}
async function request(url,options={}) {
 const cookie=required("JARVIS_SESSION_COOKIE");
 if(!cookie.startsWith("jarvis_session="))throw new Error("JARVIS_SESSION_COOKIE must contain the authenticated jarvis_session cookie.");
 const response=await fetch(url,{...options,headers:{cookie,accept:"application/json",...(options.body?{"content-type":"application/json"}:{}),...options.headers},signal:AbortSignal.timeout(30000)});
 const body=await response.json().catch(()=>({}));
 if(!response.ok)throw new Error((body.error||"HTTP "+response.status)+" ["+(body.code||response.status)+"]");
 return body;
}
async function uploadPrivatePdf(filePath){
 const folder=required("GOOGLE_DRIVE_PRIVATE_FOLDER_ID");
 const absolute=path.resolve(filePath),bytes=await readFile(absolute);
 if(bytes.length<8||bytes.length>50*1024*1024||bytes.subarray(0,5).toString("ascii")!=="%PDF-")throw new Error("Input must be a valid PDF file no larger than 50 MiB: "+absolute);
 const token=await googleAccessToken(),boundary="jarvis_cli_"+crypto.randomBytes(12).toString("hex");
 const metadata={name:path.basename(absolute),mimeType:"application/pdf",parents:[folder]};
 const body=Buffer.concat([Buffer.from("--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"+JSON.stringify(metadata)+"\r\n--"+boundary+"\r\nContent-Type: application/pdf\r\n\r\n"),bytes,Buffer.from("\r\n--"+boundary+"--")]);
 const response=await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"multipart/related; boundary="+boundary},body,signal:AbortSignal.timeout(120000)});
 const file=await response.json().catch(()=>({}));
 if(!response.ok||!file.id||file.mimeType!=="application/pdf")throw new Error("Private Drive upload failed for "+path.basename(absolute)+".");
 const verify=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(file.id)+"?fields=id,mimeType,permissions",{headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(30000)});
 const access=await verify.json().catch(()=>({}));
 if(!verify.ok||access.mimeType!=="application/pdf"||(access.permissions||[]).some(p=>["anyone","domain"].includes(p.type)))throw new Error("Drive privacy verification failed for "+path.basename(absolute)+".");
 return {fileId:file.id,name:file.name||path.basename(absolute)};
}
async function main(){
 const [command,arg]=process.argv.slice(2),base=baseUrl();
 if(command==="submit"){
  if(!arg)throw new Error("Usage: node scripts/run-batch-pdf.js submit <manifest.json>");
  const manifest=JSON.parse(await readFile(path.resolve(arg),"utf8"));
  if(!manifest||!Array.isArray(manifest.documents)||manifest.documents.length<1||manifest.documents.length>30)throw new Error("Manifest must contain 1-30 documents.");
  const documents=[];
  for(const item of manifest.documents){
   if(item?.path){documents.push(await uploadPrivatePdf(item.path));}
   else if(item?.fileId&&item?.name){documents.push({fileId:String(item.fileId),name:String(item.name)});}
   else throw new Error("Each manifest document needs either a local path or a private Drive fileId plus name.");
  }
  const batchKey=manifest.batchKey||"jarvis-batch-"+crypto.randomUUID();
  const result=await request(base+"/api/batch-pdf/batches",{method:"POST",headers:{"Idempotency-Key":batchKey},body:JSON.stringify({documents})});
  console.log(JSON.stringify(result,null,2));return;
 }
 if(command==="status"){
  if(!arg)throw new Error("Usage: node scripts/run-batch-pdf.js status <batch-uuid>");
  const result=await request(base+"/api/batch-pdf/batches/"+encodeURIComponent(arg));
  console.log(JSON.stringify(result,null,2));return;
 }
 throw new Error("Commands: submit <manifest.json> | status <batch-uuid>");
}
if(import.meta.url===pathToFileURL(process.argv[1]||"").href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
