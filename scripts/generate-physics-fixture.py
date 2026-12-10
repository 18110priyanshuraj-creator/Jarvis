from PIL import Image,ImageDraw,ImageFont
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from io import BytesIO
p='tests/fixtures/dark-board-physics.pdf'; W,H=1240,1754
def font(size,bold=False):
    candidates=['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' if bold else '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']
    for f in candidates:
        try:return ImageFont.truetype(f,size)
        except OSError:pass
    return ImageFont.load_default()
c=canvas.Canvas(p,pagesize=A4)
for n in range(2):
    im=Image.new('RGB',(W,H),(12,17,27)); d=ImageDraw.Draw(im); white=(235,241,250); blue=(100,190,255)
    d.text((90,100),'PHYSICS • NEWTONIAN MECHANICS',font=font(38,True),fill=white)
    if n==0:
        d.text((90,250),'Q1. A block of mass m slides down a smooth incline of angle theta.',font=font(29),fill=white)
        d.text((120,330),'(a) Draw the forces acting on the block.',font=font(27),fill=white)
        d.text((120,400),'(b) Find its acceleration. Use g = 9.8 m s^-2.',font=font(27),fill=white)
        d.line((220,1150,980,1150),fill=blue,width=8);d.line((220,1150,980,760),fill=blue,width=8)
        d.polygon([(600,930),(680,880),(720,960),(640,1010)],outline=white,width=7)
        d.line((680,910,760,780),fill=(255,190,100),width=7);d.polygon([(760,780),(735,805),(770,810)],fill=(255,190,100))
        d.text((300,1170),'theta',font=font(28),fill=white);d.text((785,760),'N',font=font(30),fill=white)
        d.text((90,1450),'Teacher note: worked solution follows below (not part of question).',font=font(22),fill=(180,190,205))
        d.text((90,1500),'a = g sin theta  [solution annotation]',font=font(22),fill=(180,190,205))
    else:
        d.text((90,250),'Q2. A particle moves in a circle of radius r at speed v.',font=font(29),fill=white)
        d.text((120,330),'(a) State the direction of centripetal acceleration.',font=font(27),fill=white)
        d.text((120,400),'(b) Derive the relation a = v^2/r.',font=font(27),fill=white)
        d.text((90,570),'Q3. Two forces F1 and F2 act at right angles.',font=font(29),fill=white)
        d.text((120,650),'Find the magnitude of the resultant.',font=font(27),fill=white)
        d.ellipse((330,850,850,1370),outline=blue,width=7);d.line((590,1110,840,1110),fill=white,width=6);d.line((590,1110,590,860),fill=white,width=6)
        d.text((860,1090),'F1',font=font(25),fill=white);d.text((610,820),'F2',font=font(25),fill=white)
    bio=BytesIO();im.save(bio,format='PNG',optimize=True);c.drawImage(ImageReader(BytesIO(bio.getvalue())),0,0,width=A4[0],height=A4[1]);c.showPage()
c.save()
