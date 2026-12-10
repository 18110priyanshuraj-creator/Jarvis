import express from "express";
import rateLimit from "express-rate-limit";
import { validateBatchInput } from "../services/batch-pdf/validation.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BATCH_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/;

function respondError(res,error) {
  const code=String(error?.code||"");
  const status=code==="AGENT_OS_DATABASE_UNAVAILABLE"||code==="PROVIDER_CONFIG_MISSING"?503
    :code==="BATCH_IDEMPOTENCY_CONFLICT"?409
    :code==="BATCH_PDF_PIPELINE_DISABLED"?423
    :error instanceof TypeError?400:500;
  if(status===500) console.error("[batch-pdf] request failed:",error?.name||"Error",code||"UNCLASSIFIED");
  return res.status(status).json({error:status===500?"Batch PDF request failed.":String(error?.message||"Request failed."),code:code||"BATCH_PDF_ERROR"});
}

export function createBatchPdfRouter({requireAuth,getQueue,getPipeline,isEnabled=()=>false}={}) {
  if(typeof requireAuth!=="function"||typeof getQueue!=="function"||typeof getPipeline!=="function") throw new TypeError("Batch PDF router requires session authentication, queue and pipeline providers.");
  const router=express.Router();
  const intakeLimiter=rateLimit({windowMs:60*60*1000,limit:5,standardHeaders:"draft-7",legacyHeaders:false});
  router.use(requireAuth);
  router.use((req,res,next)=>{if(!isEnabled())return res.status(423).json({error:"Batch PDF intake is disabled.",code:"BATCH_PDF_PIPELINE_DISABLED"});next();});

  router.post("/batches",intakeLimiter,async(req,res)=>{
    try {
      const batchKey=String(req.get("Idempotency-Key")||req.body?.batchKey||"").trim();
      if(!BATCH_KEY.test(batchKey)) return res.status(400).json({error:"Provide an Idempotency-Key (8-120 safe characters).",code:"INVALID_BATCH_KEY"});
      const documents=req.body?.documents;
      if(!Array.isArray(documents)||documents.length<1||documents.length>30) return res.status(400).json({error:"Submit between 1 and 30 private Google Drive PDF file references.",code:"INVALID_BATCH_SIZE"});
      const normalized=documents.map((item)=>({fileId:String(item?.fileId||"").trim(),name:String(item?.name||"").trim()}));
      if(normalized.some(x=>!x.fileId||x.fileId.length>256||!x.name||x.name.length>240||!x.name.toLowerCase().endsWith(".pdf"))) return res.status(400).json({error:"Each document needs a Drive fileId and a .pdf filename.",code:"INVALID_DOCUMENT_MANIFEST"});
      validateBatchInput({batchKey,documents:normalized});
      const result=await getPipeline().enqueueBatch({batchKey,documents:normalized,metadata:{submittedBySession:true}});
      return res.status(result.duplicate?200:202).json(result);
    } catch(error){return respondError(res,error);}
  });

  router.get("/batches/:batchId",async(req,res)=>{
    if(!UUID.test(req.params.batchId)) return res.status(400).json({error:"Batch ID must be a UUID.",code:"INVALID_BATCH_ID"});
    try {
      const status=await getQueue().getBatchStatus(req.params.batchId);
      return status?res.json(status):res.status(404).json({error:"Batch not found.",code:"BATCH_NOT_FOUND"});
    } catch(error){return respondError(res,error);}
  });
  return router;
}
