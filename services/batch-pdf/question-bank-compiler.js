import {execFile as execCb} from "node:child_process";import {promisify} from "node:util";import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";import os from "node:os";import path from "node:path";
const exec=promisify(execCb);
export async function compileQuestionBank({questions,diagrams,pageAssets,documentId,signal}) {
 if(!Array.isArray(questions)||!Array.isArray(diagrams)||!Array.isArray(pageAssets)||!questions.length||!pageAssets.length) throw new TypeError("Full question ledger, diagrams and page assets are required.");
 const dir=await mkdtemp(path.join(os.tmpdir(),"jarvis-bank-"));
 try {
  const input=path.join(dir,"input.json"),output=path.join(dir,"bank.pdf");
  const payload={questions,diagrams:diagrams.map(d=>({...d,svg:d.svg?d.svg:undefined,pngBase64:d.png?Buffer.from(d.png).toString("base64"):d.pngBase64})),pageAssets:[]};
  await writeFile(input,JSON.stringify(payload),{mode:0o600});
  await exec("python3",[path.resolve("scripts/compile-question-bank.py"),input,output],{signal,timeout:180000,maxBuffer:8*1024*1024});
  return {bytes:new Uint8Array(await readFile(output)),whiteBackground:true,documentId,pageCount:pageAssets.length};
 } finally {await rm(dir,{recursive:true,force:true});}
}
