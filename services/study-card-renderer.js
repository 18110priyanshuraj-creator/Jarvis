import zlib from "node:zlib";

const WIDTH = 1600;
const HEIGHT = 2000;
const FONT = {
  "A":["01110","10001","10001","11111","10001","10001","10001"],
  "B":["11110","10001","10001","11110","10001","10001","11110"],
  "C":["01111","10000","10000","10000","10000","10000","01111"],
  "D":["11110","10001","10001","10001","10001","10001","11110"],
  "E":["11111","10000","10000","11110","10000","10000","11111"],
  "F":["11111","10000","10000","11110","10000","10000","10000"],
  "G":["01111","10000","10000","10111","10001","10001","01111"],
  "H":["10001","10001","10001","11111","10001","10001","10001"],
  "I":["11111","00100","00100","00100","00100","00100","11111"],
  "J":["00111","00010","00010","00010","10010","10010","01100"],
  "K":["10001","10010","10100","11000","10100","10010","10001"],
  "L":["10000","10000","10000","10000","10000","10000","11111"],
  "M":["10001","11011","10101","10101","10001","10001","10001"],
  "N":["10001","11001","10101","10011","10001","10001","10001"],
  "O":["01110","10001","10001","10001","10001","10001","01110"],
  "P":["11110","10001","10001","11110","10000","10000","10000"],
  "Q":["01110","10001","10001","10001","10101","10010","01101"],
  "R":["11110","10001","10001","11110","10100","10010","10001"],
  "S":["01111","10000","10000","01110","00001","00001","11110"],
  "T":["11111","00100","00100","00100","00100","00100","00100"],
  "U":["10001","10001","10001","10001","10001","10001","01110"],
  "V":["10001","10001","10001","10001","10001","01010","00100"],
  "W":["10001","10001","10001","10101","10101","10101","01010"],
  "X":["10001","10001","01010","00100","01010","10001","10001"],
  "Y":["10001","10001","01010","00100","00100","00100","00100"],
  "Z":["11111","00001","00010","00100","01000","10000","11111"],
  "0":["01110","10001","10011","10101","11001","10001","01110"],
  "1":["00100","01100","00100","00100","00100","00100","01110"],
  "2":["01110","10001","00001","00010","00100","01000","11111"],
  "3":["11110","00001","00001","01110","00001","00001","11110"],
  "4":["00010","00110","01010","10010","11111","00010","00010"],
  "5":["11111","10000","10000","11110","00001","00001","11110"],
  "6":["01110","10000","10000","11110","10001","10001","01110"],
  "7":["11111","00001","00010","00100","01000","01000","01000"],
  "8":["01110","10001","10001","01110","10001","10001","01110"],
  "9":["01110","10001","10001","01111","00001","00001","01110"],
  " ":["00000","00000","00000","00000","00000","00000","00000"],
  ".":["00000","00000","00000","00000","00000","00110","00110"],
  ",":["00000","00000","00000","00000","00110","00110","00100"],
  ":":["00000","00110","00110","00000","00110","00110","00000"],
  ";":["00000","00110","00110","00000","00110","00110","00100"],
  "!":["00100","00100","00100","00100","00100","00000","00100"],
  "?":["01110","10001","00001","00010","00100","00000","00100"],
  "+":["00000","00100","00100","11111","00100","00100","00000"],
  "-":["00000","00000","00000","11111","00000","00000","00000"],
  "=":["00000","11111","00000","11111","00000","00000","00000"],
  "/":["00001","00010","00010","00100","01000","01000","10000"],
  "*":["00000","10101","01110","11111","01110","10101","00000"],
  "^":["00100","01010","10001","00000","00000","00000","00000"],
  "_":["00000","00000","00000","00000","00000","00000","11111"],
  "(":["00010","00100","01000","01000","01000","00100","00010"],
  ")":["01000","00100","00010","00010","00010","00100","01000"],
  "[":["01110","01000","01000","01000","01000","01000","01110"],
  "]":["01110","00010","00010","00010","00010","00010","01110"],
  "%":["11001","11010","00100","01000","10110","00110","00000"],
  "<":["00010","00100","01000","10000","01000","00100","00010"],
  ">":["01000","00100","00010","00001","00010","00100","01000"],
  "'":["00100","00100","00000","00000","00000","00000","00000"],
  "\"":["01010","01010","00000","00000","00000","00000","00000"],
  "&":["01100","10010","10100","01000","10101","10010","01101"],
  "|":["00100","00100","00100","00100","00100","00100","00100"]
};

const COLORS = {
  background:[8,17,34,255], panel:[18,35,60,255], panel2:[23,47,76,255],
  accent:[65,210,220,255], white:[244,248,255,255],
  muted:[171,190,211,255], line:[48,75,105,255], bullet:[255,198,95,255]
};

function ascii(value) {
  return String(value || "")
    .replace(/×/g," x ").replace(/÷/g," / ").replace(/π/g,"PI").replace(/θ/g,"THETA")
    .replace(/Δ/g,"DELTA").replace(/μ/g,"MU").replace(/°/g," DEG").replace(/√/g,"SQRT ")
    .replace(/≤/g,"<=").replace(/≥/g,">=").replace(/²/g,"^2").replace(/³/g,"^3")
    .replace(/[₀-₉]/g,c=>String("₀₁₂₃₄₅₆₇₈₉".indexOf(c)))
    .replace(/[–—]/g,"-").replace(/[“”]/g,'"').replace(/[‘’]/g,"'")
    .replace(/[^\x20-\x7E]/g," ").replace(/\s+/g," ").trim().toUpperCase();
}

function color(hex) {
  const s=String(hex||"").replace("#","");
  if(!/^[0-9a-f]{6}$/i.test(s)) return COLORS.white;
  return [parseInt(s.slice(0,2),16),parseInt(s.slice(2,4),16),parseInt(s.slice(4,6),16),255];
}

function rect(pixels,x,y,w,h,c) {
  const left=Math.max(0,Math.floor(x)), top=Math.max(0,Math.floor(y));
  const right=Math.min(WIDTH,Math.ceil(x+w)), bottom=Math.min(HEIGHT,Math.ceil(y+h));
  if(right<=left||bottom<=top) return;
  const rgba=Buffer.from(c);
  for(let row=top;row<bottom;row++) {
    let offset=(row*WIDTH+left)*4;
    for(let col=left;col<right;col++,offset+=4) rgba.copy(pixels,offset);
  }
}

function textWidth(text,scale) { return ascii(text).length*6*scale; }

function drawText(pixels,value,x,y,scale,c,maxWidth=WIDTH-160) {
  const text=ascii(value);
  const maxChars=Math.max(1,Math.floor(maxWidth/(6*scale)));
  const words=text.split(" ");
  const lines=[];
  let current="";
  for(const word of words) {
    if(!word) continue;
    if(word.length>maxChars) {
      if(current) lines.push(current);
      current="";
      for(let i=0;i<word.length;i+=maxChars) lines.push(word.slice(i,i+maxChars));
      continue;
    }
    const next=current?current+" "+word:word;
    if(next.length>maxChars) { lines.push(current); current=word; }
    else current=next;
  }
  if(current) lines.push(current);
  let yy=y;
  for(const line of lines) {
    let xx=x;
    for(const ch of line) {
      const glyph=FONT[ch]||FONT["?"];
      for(let gy=0;gy<7;gy++) for(let gx=0;gx<5;gx++) {
        if(glyph[gy][gx]==="1") rect(pixels,xx+gx*scale,yy+gy*scale,scale,scale,c);
      }
      xx+=6*scale;
    }
    yy+=9*scale;
  }
  return {lines:lines.length,height:lines.length*9*scale};
}

function wrapLines(value,maxChars) {
  const text=ascii(value);
  const words=text.split(" ");
  const out=[];
  let line="";
  for(const word of words) {
    if(!word) continue;
    if(word.length>maxChars) {
      if(line) out.push(line);
      line="";
      for(let i=0;i<word.length;i+=maxChars) out.push(word.slice(i,i+maxChars));
      continue;
    }
    const next=line?line+" "+word:word;
    if(next.length>maxChars) { out.push(line); line=word; }
    else line=next;
  }
  if(line) out.push(line);
  return out;
}

function crc32(buffer) {
  let crc=0xffffffff;
  for(const byte of buffer) {
    crc^=byte;
    for(let i=0;i<8;i++) crc=(crc>>>1)^((crc&1)?0xedb88320:0);
  }
  return (crc^0xffffffff)>>>0;
}

function chunk(type,data) {
  const name=Buffer.from(type);
  const length=Buffer.alloc(4); length.writeUInt32BE(data.length);
  const checksum=Buffer.alloc(4); checksum.writeUInt32BE(crc32(Buffer.concat([name,data])));
  return Buffer.concat([length,name,data,checksum]);
}

function encodePng(pixels) {
  const stride=WIDTH*4;
  const raw=Buffer.alloc((stride+1)*HEIGHT);
  for(let y=0;y<HEIGHT;y++) {
    const target=y*(stride+1);
    raw[target]=0;
    pixels.copy(raw,target+1,y*stride,(y+1)*stride);
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(WIDTH,0); header.writeUInt32BE(HEIGHT,4);
  header[8]=8; header[9]=6; header[10]=0; header[11]=0; header[12]=0;
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk("IHDR",header),
    chunk("IDAT",zlib.deflateSync(raw,{level:8})),
    chunk("IEND",Buffer.alloc(0))
  ]);
}

export function normalizeStudyCard(input={}) {
  if(!input||typeof input!=="object"||Array.isArray(input)) throw new TypeError("Study card payload must be an object.");
  const title=cleanField(input.title,120,"title");
  const subject=cleanField(input.subject||"JEE STUDY",48,"subject");
  const topic=cleanField(input.topic||"",100,"topic");
  const kind=["formula_sheet","notes","practice_questions"].includes(input.kind)?input.kind:"notes";
  if(!title) throw new TypeError("Study card title is required.");
  if(!Array.isArray(input.sections)||input.sections.length<1||input.sections.length>5) throw new TypeError("Study card must contain 1 to 5 sections.");
  const sections=input.sections.map((section,index)=>{
    if(!section||typeof section!=="object"||Array.isArray(section)) throw new TypeError("Invalid section at index "+index+".");
    const heading=cleanField(section.heading,70,"section heading");
    if(!heading) throw new TypeError("Every section needs a heading.");
    if(!Array.isArray(section.lines)||section.lines.length>4) throw new TypeError("Each section must contain 1 to 4 lines.");
    const lines=section.lines.map(v=>cleanField(v,240,"section line")).filter(Boolean);
    if(!lines.length) throw new TypeError("Every section needs at least one content line.");
    return {heading,lines};
  });
  const footer=cleanField(input.footer||"JEE MAIN | PRIVATE STUDY MATERIAL",100,"footer");
  const totalChars=title.length+subject.length+topic.length+sections.reduce((n,s)=>n+s.heading.length+s.lines.join("").length,0);
  if(totalChars>6000) throw new TypeError("Study card content exceeds the 6,000 character limit.");
  return {title,subject,topic,kind,sections,footer};
}

function cleanField(value,max,label="field") {
  if(typeof value!=="string") return "";
  const normalized=value.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g," ").replace(/\s+/g," ").trim();
  if(normalized.length>max) throw new TypeError("Study card "+label+" exceeds "+max+" characters.");
  return normalized;
}

export function renderStudyCard(input={}) {
  const card=normalizeStudyCard(input);
  const pixels=Buffer.alloc(WIDTH*HEIGHT*4);
  rect(pixels,0,0,WIDTH,HEIGHT,COLORS.background);
  rect(pixels,56,56,1488,1888,COLORS.panel);
  rect(pixels,88,88,1424,8,COLORS.accent);
  drawText(pixels,"JEE STUDY CARD",112,132,3,COLORS.accent,1376);
  drawText(pixels,card.subject,112,220,3,COLORS.muted,1376);
  let titleY=300;
  const title=drawText(pixels,card.title,112,titleY,5,COLORS.white,1376);
  titleY+=Math.max(100,title.height+24);
  if(card.topic) {
    drawText(pixels,card.topic,112,titleY,3,COLORS.accent,1376);
    titleY+=70;
  }
  rect(pixels,112,titleY,1376,3,COLORS.line);
  let y=titleY+42;
  for(const section of card.sections) {
    const heading=drawText(pixels,section.heading,142,y+18,3,COLORS.accent,1280);
    const headingHeight=Math.max(36,heading.height);
    rect(pixels,112,y,1376,headingHeight+28,COLORS.panel2);
    drawText(pixels,section.heading,142,y+18,3,COLORS.accent,1280);
    y+=headingHeight+42;
    for(const line of section.lines) {
      const lines=wrapLines(line,76);
      for(const wrapped of lines) {
        rect(pixels,142,y+8,9,9,COLORS.bullet);
        drawText(pixels,wrapped,180,y,3,COLORS.white,1260);
        y+=31;
      }
    }
    y+=16;
    if(y>1770) throw new TypeError("Study card content is too long for a single 1600 x 2000 image.");
  }
  rect(pixels,112,1840,1376,2,COLORS.line);
  drawText(pixels,card.footer,112,1870,2,COLORS.muted,1376);
  return encodePng(pixels);
}

export const STUDY_CARD_RENDERER_LIMITS=Object.freeze({width:WIDTH,height:HEIGHT,maxSections:5,maxLinesPerSection:4,maxTotalCharacters:6000,format:"PNG",deterministic:true,externalImageProvider:false});
