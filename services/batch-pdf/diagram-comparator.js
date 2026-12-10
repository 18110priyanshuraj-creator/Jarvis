import {execFile as execCb} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const exec=promisify(execCb);

/** Compare normalized foreground geometry, not raw page pixels. Optional verifier must return {score:0..1}. */
export async function compareDiagramCrop({sourceCropPng,svg,signal,visionVerifier}){
  const dir=await mkdtemp(path.join(os.tmpdir(),"jarvis-diagram-"));
  try{
    const src=path.join(dir,"source.png"),vec=path.join(dir,"vector.svg"),out=path.join(dir,"render.png");
    await writeFile(src,sourceCropPng,{mode:0o600}); await writeFile(vec,svg,{mode:0o600});
    await exec("rsvg-convert",["-o",out,"-w","1000","-h","700",vec],{signal,timeout:30000});
    const rendered=await readFile(out);
    const script=`import sys,json,numpy as np
from PIL import Image
from skimage.metrics import structural_similarity
from skimage.feature import canny
def load(p):
 im=Image.open(p).convert("RGBA")
 bg=Image.new("RGBA",im.size,(255,255,255,255)); im=Image.alpha_composite(bg,im).convert("L").resize((512,358),Image.Resampling.LANCZOS)
 a=np.asarray(im,dtype=np.float32)/255.0
 # Normalize whiteboard/chalkboard polarity and compare foreground geometry.
 if np.mean(a)<0.5: a=1.0-a
 fg=a<0.80
 return a,fg
a,fa=load(sys.argv[1]); b,fb=load(sys.argv[2])
ssim=float(structural_similarity(a,b,data_range=1.0))
ea=canny(fa.astype(float),sigma=1.2); eb=canny(fb.astype(float),sigma=1.2)
inter=np.logical_and(ea,eb).sum(); union=np.logical_or(ea,eb).sum()
iou=float(inter/union) if union else 0.0
# SSIM + edge IoU deliberately conservative; either severe structural or geometry mismatch depresses score.
score=max(0.0,min(1.0,0.55*ssim+0.45*iou))
print(json.dumps({"fidelityScore":score,"method":"foreground_ssim_edge_iou","evidence":{"ssim":ssim,"edgeIoU":iou,"weights":{"ssim":0.55,"edgeIoU":0.45}}}))
`;
    const result=JSON.parse((await exec("python3",["-c",script,src,out],{signal,timeout:30000})).stdout);
    if(visionVerifier){
      const verdict=await visionVerifier({sourceCropPng,renderedPng:rendered,svg,signal});
      const score=Number(verdict?.score);
      if(!Number.isFinite(score)||score<0||score>1) throw new Error("Vision verifier returned invalid score.");
      result.evidence.visionVerifier={score,findings:verdict.findings||[]};
      result.fidelityScore=Math.min(result.fidelityScore,score);
      result.method+="+vision_min_gate";
    }
    return result;
  }finally{await rm(dir,{recursive:true,force:true});}
}
