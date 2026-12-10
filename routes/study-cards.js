import crypto from "node:crypto";
import express from "express";
import rateLimit from "express-rate-limit";
import { renderStudyCard } from "../services/study-card-renderer.js";

function safeEqual(left,right) {
  const a=Buffer.from(String(left||""));
  const b=Buffer.from(String(right||""));
  return a.length>0&&a.length===b.length&&crypto.timingSafeEqual(a,b);
}

export function createStudyCardsRouter({requireAuth,getApiKey=()=>""}={}) {
  if(typeof requireAuth!=="function") throw new TypeError("Study card router requires the existing JARVIS authentication middleware.");
  const router=express.Router();
  const renderLimiter=rateLimit({windowMs:15*60*1000,limit:12,standardHeaders:"draft-7",legacyHeaders:false});

  function authenticateRenderRequest(req,res,next) {
    const expected=typeof getApiKey==="function"?getApiKey():"";
    const supplied=req.get("X-Jarvis-Study-Card-Key")||"";
    if(expected&&safeEqual(supplied,expected)) return next();
    return requireAuth(req,res,next);
  }

  router.post("/render",renderLimiter,authenticateRenderRequest,(req,res)=>{
    try {
      const png=renderStudyCard(req.body||{});
      res.setHeader("Content-Type","image/png");
      res.setHeader("Content-Length",String(png.length));
      res.setHeader("Content-Disposition",'attachment; filename="jee-study-card.png"');
      res.setHeader("Cache-Control","no-store");
      res.setHeader("X-Content-Type-Options","nosniff");
      return res.status(200).send(png);
    } catch(error) {
      const status=error instanceof TypeError?400:500;
      if(status===500) console.error("[study-card] render failed:",error?.name||"Error");
      return res.status(status).json({error:status===400?error.message:"Study card rendering failed."});
    }
  });

  return router;
}
