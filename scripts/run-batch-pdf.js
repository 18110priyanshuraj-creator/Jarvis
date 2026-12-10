#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

function fail(message){console.error(message);process.exitCode=1;}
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
async function main(){
 const [command,arg]=process.argv.slice(2);const base=baseUrl();
 if(command==="submit"){
  if(!arg)throw new Error("Usage: node scripts/run-batch-pdf.js submit <manifest.json>");
  const manifest=JSON.parse(await readFile(path.resolve(arg),"utf8"));
  if(!manifest||!Array.isArray(manifest.documents)||manifest.documents.length<1||manifest.documents.length>30)throw new Error("Manifest must contain 1-30 documents.");
  const batchKey=manifest.batchKey||"jarvis-batch-"+crypto.randomUUID();
  const result=await request(base+"/api/batch-pdf/batches",{method:"POST",headers:{"Idempotency-Key":batchKey},body:JSON.stringify({batchKey,documents:manifest.documents})});
  console.log(JSON.stringify(result,null,2));return;
 }
 if(command==="status"){
  if(!arg)throw new Error("Usage: node scripts/run-batch-pdf.js status <batch-uuid>");
  const result=await request(base+"/api/batch-pdf/batches/"+encodeURIComponent(arg));
  console.log(JSON.stringify(result,null,2));return;
 }
 throw new Error("Commands: submit <manifest.json> | status <batch-uuid>");
}
import crypto from "node:crypto";
main().catch(error=>fail(error.message));
if(import.meta.url===pathToFileURL(process.argv[1]||"").href) { /* entrypoint intentionally has no import-time side effects */ }
