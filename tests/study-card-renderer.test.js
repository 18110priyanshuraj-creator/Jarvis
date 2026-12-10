import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeStudyCard, renderStudyCard, STUDY_CARD_RENDERER_LIMITS } from "../services/study-card-renderer.js";

const fixture={
  title:"Newton's Second Law",
  subject:"JEE PHYSICS",
  topic:"Force, mass and acceleration",
  kind:"formula_sheet",
  sections:[
    {heading:"CORE FORMULA",lines:["F = m x a","SI unit: newton (N) = kg m/s^2"]},
    {heading:"QUICK CHECK",lines:["m = 2 kg, a = 3 m/s^2","F = 2 x 3 = 6 N"]}
  ]
};

test("normalizes study card content and limits",()=>{
  const card=normalizeStudyCard(fixture);
  assert.equal(card.kind,"formula_sheet");
  assert.equal(card.sections.length,2);
  assert.equal(STUDY_CARD_RENDERER_LIMITS.width,1600);
  assert.equal(STUDY_CARD_RENDERER_LIMITS.externalImageProvider,false);
});

test("renders a valid deterministic PNG without an AI image provider",()=>{
  const first=renderStudyCard(fixture);
  const second=renderStudyCard(fixture);
  assert.equal(first.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  assert.equal(first.readUInt32BE(16),1600);
  assert.equal(first.readUInt32BE(20),2000);
  assert.deepEqual(first,second);
  assert.ok(first.length>1000);
});

test("rejects empty and excessive content before rasterization",()=>{
  assert.throws(()=>normalizeStudyCard({title:"",sections:[]}),/title/i);
  assert.throws(()=>normalizeStudyCard({title:"A",sections:[]}),/1 to 5 sections/i);
  assert.throws(()=>normalizeStudyCard({title:"A",sections:[{heading:"",lines:["x"]}]}),/heading/i);
  assert.throws(()=>normalizeStudyCard({title:"A",sections:[{heading:"Valid",lines:["X".repeat(241)]}]}),/exceeds 240/i);
  assert.throws(()=>renderStudyCard({title:"Long",sections:[{heading:"Content",lines:Array(4).fill("A".repeat(150))},{heading:"More",lines:Array(4).fill("B".repeat(150))},{heading:"More",lines:Array(4).fill("C".repeat(150))},{heading:"More",lines:Array(4).fill("D".repeat(150))},{heading:"More",lines:Array(4).fill("E".repeat(150))}]}),/too long/i);
});
