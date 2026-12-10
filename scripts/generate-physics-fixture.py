from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.lib.colors import Color
from reportlab.lib.units import mm
p='tests/fixtures/dark-board-physics.pdf'
c=canvas.Canvas(p,pagesize=A4)
for n in range(2):
    c.setFillColorRGB(0.035,0.045,0.07); c.rect(0,0,*A4,fill=1,stroke=0)
    c.setFillColorRGB(.92,.94,.98); c.setFont('Helvetica-Bold',18); c.drawString(20*mm,270*mm,'PHYSICS • NEWTONIAN MECHANICS')
    c.setFont('Helvetica',14)
    if n==0:
        c.drawString(20*mm,245*mm,'Q1. A block of mass m slides down a smooth incline of angle θ.')
        c.drawString(25*mm,230*mm,'(a) Draw the forces acting on the block.')
        c.drawString(25*mm,215*mm,'(b) Find its acceleration. Use g = 9.8 m s^-2.')
        c.setStrokeColorRGB(.9,.95,1); c.setLineWidth(2)
        c.line(55*mm,130*mm,150*mm,130*mm); c.line(55*mm,130*mm,150*mm,185*mm)
        c.line(105*mm,159*mm,119*mm,151*mm); c.line(119*mm,151*mm,113*mm,164*mm)
        c.rect(101*mm,153*mm,16*mm,16*mm,stroke=1,fill=0)
        c.drawString(75*mm,120*mm,'θ'); c.drawString(120*mm,174*mm,'N')
        c.drawString(20*mm,75*mm,'Teacher note: worked solution follows below (not part of question).')
        c.setFont('Helvetica-Oblique',12); c.drawString(20*mm,60*mm,'a = g sin θ  (solution annotation)')
    else:
        c.drawString(20*mm,245*mm,'Q2. A particle moves in a circle of radius r at speed v.')
        c.drawString(25*mm,230*mm,'(a) State the direction of centripetal acceleration.')
        c.drawString(25*mm,215*mm,'(b) Derive the relation a = v²/r.')
        c.drawString(20*mm,175*mm,'Q3. Two forces F1 and F2 act at right angles.')
        c.drawString(25*mm,160*mm,'Find the magnitude of the resultant.')
    c.showPage()
c.save()
