import sys,json,base64,re
from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate,Paragraph,Spacer,Image,PageBreak,KeepTogether
from reportlab.lib.styles import getSampleStyleSheet,ParagraphStyle
from reportlab.lib import colors
from reportlab.lib.units import mm
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfbase import pdfmetrics
from reportlab.lib.enums import TA_LEFT
from io import BytesIO
data=json.load(open(sys.argv[1],encoding='utf-8')); out=sys.argv[2]
styles=getSampleStyleSheet(); styles.add(ParagraphStyle(name='Question',parent=styles['BodyText'],fontName='Helvetica',fontSize=11,leading=16,spaceAfter=8,textColor=colors.black))
story=[Paragraph('JEE Question Bank',styles['Title']),Spacer(1,8)]
def esc(s): return str(s).replace('&','&amp;').replace('<','&lt;').replace('>','&gt;').replace('\\(','').replace('\\)','')
for q in sorted(data['questions'],key=lambda x:int(x.get('sequenceNo',0))):
    v=q.get('visualContent') or {}; text=esc(v.get('transcription',''))
    # No raw TeX: render supported math tokens to readable Unicode; unknown commands are rejected upstream.
    for expr in v.get('math',[]): text += '<br/><font name="Courier">'+esc(expr.replace('\\frac','').replace('{','').replace('}','').replace('\\times','×').replace('\\pi','π').replace('\\theta','θ').replace('^2','²').replace('_1','₁'))+'</font>'
    story.append(KeepTogether([Paragraph('Q'+str(q['sequenceNo'])+'. '+text,styles['Question'])]))
    for d in data['diagrams']:
        if int(d.get('questionSequenceNo',-1))==int(q['sequenceNo']):
            story.append(Paragraph('Diagram',styles['Italic']))
            # vector SVG is rasterized separately in adapter prior to compiler in production; never trust inline active SVG.
for p in data['pageAssets']:
    if p.get('base64'):
        raw=base64.b64decode(p['base64']); im=Image(BytesIO(raw),width=175*mm,height=240*mm,kind='proportional')
        story.extend([PageBreak(),Paragraph('Source page '+str(p['pageNumber']),styles['Heading2']),im])
def page(canvas,doc):
    canvas.saveState(); canvas.setFillColor(colors.white); canvas.rect(0,0,*A4,fill=1,stroke=0); canvas.setFillColor(colors.black); canvas.setFont('Helvetica',8); canvas.drawString(18*mm,10*mm,'JARVIS • Question Bank'); canvas.restoreState()
doc=SimpleDocTemplate(out,pagesize=A4,rightMargin=18*mm,leftMargin=18*mm,topMargin=18*mm,bottomMargin=18*mm,title='JEE Question Bank',author='JARVIS')
doc.build(story)
