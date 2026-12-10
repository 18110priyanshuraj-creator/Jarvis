import sys,json,re
import fitz
from PIL import Image
path=sys.argv[1]; doc=fitz.open(path); leaks=0; white=True; seq=[]; embedded_images=0; rendered_math_pixels=0
for page in doc:
    text=page.get_text()
    leaks += len(re.findall(r'\\\\(?:frac|sqrt|begin|end|left|right|cdot|times|alpha|beta|theta|pi|mu|vec)\\b|\\$|\\\\[A-Za-z]+',text))
    seq += [int(x) for x in re.findall(r'\\bQ(\\d+)\\.',text)]
    embedded_images += len(page.get_images(full=True))
    pix=page.get_pixmap(matrix=fitz.Matrix(1,1),alpha=False)
    img=Image.frombytes('RGB',[pix.width,pix.height],pix.samples)
    corners=[img.getpixel((x,y)) for x,y in [(0,0),(img.width-1,0),(0,img.height-1),(img.width-1,img.height-1)]]
    white=white and all(min(c)>245 for c in corners)
    rendered_math_pixels += sum(1 for x in range(0,img.width,8) for y in range(0,img.height,8) if img.getpixel((x,y))!=(255,255,255))
ordered=seq==sorted(seq) and len(seq)==len(set(seq))
result={'visualQaPassed':white and leaks==0 and ordered,'whiteBackground':white,'mathLeakCount':leaks,'sequenceValid':ordered,'pageCount':len(doc),'embeddedImageCount':embedded_images,'renderedContentPixelSamples':rendered_math_pixels}
print(json.dumps(result))
if not result['visualQaPassed'] or embedded_images<1: sys.exit(2)
