import sys, json, base64, re, io
from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Image, KeepTogether
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib import colors
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.utils import ImageReader
from PIL import Image as PILImage
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import cairosvg

data=json.load(open(sys.argv[1],encoding="utf-8")); out=sys.argv[2]
styles=getSampleStyleSheet()
styles.add(ParagraphStyle(name="Question",parent=styles["BodyText"],fontName="Helvetica",fontSize=11,leading=16,spaceAfter=8,textColor=colors.black))
styles.add(ParagraphStyle(name="SubQuestion",parent=styles["BodyText"],fontName="Helvetica",fontSize=10,leading=14,leftIndent=12,spaceAfter=5,textColor=colors.black))
story=[Paragraph("JEE Question Bank",styles["Title"]),Spacer(1,8)]
ALLOWED_COMMANDS={"frac","sqrt","times","cdot","pi","theta","mu","alpha","beta","gamma","Delta","omega","vec","hat","overrightarrow","sin","cos","tan","log","ln","sum","int","leq","geq","neq","approx","pm","infty","mathrm","mathbf","left","right"}
def normalize_math(expr):
    expr=str(expr).strip()
    if not expr: return ""
    expr=expr.replace("−","-").replace("×",r"\times").replace("π",r"\pi").replace("θ",r"\theta").replace("μ",r"\mu").replace("α",r"\alpha").replace("β",r"\beta").replace("γ",r"\gamma").replace("ω",r"\omega").replace("Δ",r"\Delta")
    expr=expr.replace("²","^{2}").replace("³","^{3}").replace("₁","_{1}").replace("₂","_{2}").replace("₃","_{3}")
    expr=re.sub(r"(?<![\\A-Za-z])([A-Za-z])\s*\^\s*([A-Za-z0-9+-]+)",r"\1^{\2}",expr)
    expr=re.sub(r"(?<![\\A-Za-z])([A-Za-z])\s*_\s*([A-Za-z0-9+-]+)",r"\1_{\2}",expr)
    for command in re.findall(r"\\([A-Za-z]+)",expr):
        if command not in ALLOWED_COMMANDS: raise ValueError("Unsupported math command: "+command)
    if re.search(r"\\(?:input|include|write|openout|read|catcode|def|newcommand|usepackage)",expr): raise ValueError("Unsafe TeX command")
    if not (expr.startswith("$") and expr.endswith("$")): expr="$"+expr+"$"
    return expr
def math_png(expr):
    normalized=normalize_math(expr)
    if not normalized: return None
    fig=plt.figure(figsize=(8,0.8),dpi=240)
    fig.patch.set_alpha(0)
    fig.text(0.02,0.5,normalized,fontsize=17,va="center",color="black")
    buf=io.BytesIO()
    try: fig.savefig(buf,format="png",dpi=240,transparent=True,bbox_inches="tight",pad_inches=0.08)
    except Exception as exc: raise ValueError("Math typesetting failed for expression: "+str(expr)) from exc
    finally: plt.close(fig)
    buf.seek(0); return buf
def safe_text(value):
    value=str(value or "")
    if re.search(r"\\[A-Za-z]+|\$|\{|\}",value): raise ValueError("Raw LaTeX or unbalanced math markup found in transcription.")
    return value.replace("&","&amp;").replace("<","&lt;").replace(">","&gt;")
def add_diagram(diagram):
    svg=diagram.get("svg")
    png=diagram.get("pngBase64")
    if svg:
        rendered=cairosvg.svg2png(bytestring=svg.encode("utf-8"),output_width=1800,output_height=1260)
        image=PILImage.open(io.BytesIO(rendered)).convert("RGBA")
    elif png:
        image=PILImage.open(io.BytesIO(base64.b64decode(png,validate=True))).convert("RGBA")
    else: raise ValueError("Diagram has neither SVG nor PNG payload.")
    image.thumbnail((1800,1260),PILImage.Resampling.LANCZOS)
    buf=io.BytesIO(); image.save(buf,format="PNG",dpi=(300,300)); buf.seek(0)
    story.append(Image(buf,width=165*mm,height=115.5*mm,kind="proportional",hAlign="CENTER"))
for q in sorted(data["questions"],key=lambda x:int(x.get("sequenceNo",0))):
    v=q.get("visualContent") or {}
    text=safe_text(v.get("transcription",""))
    blocks=[Paragraph("Q"+str(int(q["sequenceNo"]))+". "+text,styles["Question"])]
    for expr in v.get("math",[]):
        rendered=math_png(expr)
        if rendered: blocks.append(Image(rendered,width=160*mm,height=22*mm,kind="proportional"))
    story.append(KeepTogether(blocks))
    for sub in v.get("subquestions",[]):
        story.append(Paragraph(safe_text(sub.get("label",""))+" "+safe_text(sub.get("transcription","")),styles["SubQuestion"]))
    for diagram in data["diagrams"]:
        if int(diagram.get("questionSequenceNo",-1))==int(q["sequenceNo"]): add_diagram(diagram)
def page(canvas,doc):
    canvas.saveState(); canvas.setFillColor(colors.white); canvas.rect(0,0,*A4,fill=1,stroke=0); canvas.setFillColor(colors.black); canvas.setFont("Helvetica",8); canvas.drawString(18*mm,10*mm,"JARVIS • Question Bank"); canvas.restoreState()
doc=SimpleDocTemplate(out,pagesize=A4,rightMargin=18*mm,leftMargin=18*mm,topMargin=18*mm,bottomMargin=18*mm,title="JEE Question Bank",author="JARVIS")
doc.build(story)
