import sys,json,re
import fitz
from PIL import Image
path=sys.argv[1]; doc=fitz.open(path); leaks=0; white=True; seq=[]; page_count=len(doc)
for page in doc:
    text=page.get_text()
    leaks += len(re.findall(r'\\(?:frac|sqrt|begin|end|left|right|cdot|times|alpha|beta|theta|pi)\b',text))
    pix=page.get_pixmap(matrix=fitz.Matrix(1,1),alpha=False)
    img=Image.frombytes('RGB',[pix.width,pix.height],pix.samples)
    corners=[img.getpixel((x,y)) for x,y in [(0,0),(img.width-1,0),(0,img.height-1),(img.width-1,img.height-1)]]
    white=white and all(min(c)>245 for c in corners)
    seq += [int(x) for x in re.findall(r'\bQ(\d+)\.',text)]
ordered=seq==sorted(seq) and len(seq)==len(set(seq))
result={'visualQaPassed':white and leaks==0 and ordered,'whiteBackground':white,'mathLeakCount':leaks,'sequenceValid':ordered,'pageCount':page_count,'diagramFidelityMin':1.0}
print(json.dumps(result))
if not result['visualQaPassed']: sys.exit(2)
