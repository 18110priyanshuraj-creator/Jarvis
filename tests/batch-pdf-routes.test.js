import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createBatchPdfRouter } from "../routes/batch-pdf.js";

const batchId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
async function withServer(handler,enabled=true){
 const app=express();app.use(express.json({limit:"1mb"}));
 const requireAuth=(req,res,next)=>req.headers.cookie==="jarvis_session=valid"?(req.sessionToken="valid",next()):res.status(401).json({error:"Unauthorized"});
 const calls=[];
 const pipeline={async enqueueBatch(args){calls.push(args);return {batchId,duplicate:false,documentCount:args.documents.length};}};
 const queue={async getBatchStatus(id){return id===batchId?{batch:{batch_id:id},documents:[]}:null;}};
 app.use("/api/batch-pdf",createBatchPdfRouter({requireAuth,getQueue:()=>queue,getPipeline:()=>pipeline,isEnabled:()=>enabled}));
 const server=app.listen(0);await new Promise(resolve=>server.once("listening",resolve));
 try{await handler("http://127.0.0.1:"+server.address().port,calls);}finally{await new Promise(resolve=>server.close(resolve));}
}
test("batch PDF API requires session auth and accepts validated private Drive manifest",async()=>withServer(async base=>{
 const unauthorized=await fetch(base+"/api/batch-pdf/batches",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({batchKey:"batch-2026",documents:[{fileId:"drive-file-01",name:"paper.pdf"}]})});
 assert.equal(unauthorized.status,401);
 const accepted=await fetch(base+"/api/batch-pdf/batches",{method:"POST",headers:{cookie:"jarvis_session=valid","content-type":"application/json","Idempotency-Key":"batch-2026"},body:JSON.stringify({documents:[{fileId:"drive-file-01",name:"paper.pdf"}]})});
 assert.equal(accepted.status,202);assert.equal((await accepted.json()).batchId,batchId);
 const status=await fetch(base+"/api/batch-pdf/batches/"+batchId,{headers:{cookie:"jarvis_session=valid"}});
 assert.equal(status.status,200);
}));
test("batch PDF API rejects malformed manifests and stays disabled by default",async()=>{
 await withServer(async base=>{
  const response=await fetch(base+"/api/batch-pdf/batches",{method:"POST",headers:{cookie:"jarvis_session=valid","content-type":"application/json","Idempotency-Key":"batch-2026"},body:JSON.stringify({documents:[{fileId:"x",name:"not-a-pdf.txt"}]})});
  assert.equal(response.status,400);
 });
 await withServer(async base=>{
  const response=await fetch(base+"/api/batch-pdf/batches",{method:"POST",headers:{cookie:"jarvis_session=valid","content-type":"application/json","Idempotency-Key":"batch-2026"},body:JSON.stringify({documents:[{fileId:"drive-file-01",name:"paper.pdf"}]})});
  assert.equal(response.status,423);
 },false);
});
