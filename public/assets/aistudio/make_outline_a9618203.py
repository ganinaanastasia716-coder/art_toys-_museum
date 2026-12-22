#!/usr/bin/env python3
"""Генератор векторных контуров игрушек для главного экрана.
Использование:
  pip install rembg onnxruntime opencv-python-headless numpy pillow
  python3 tools/make_outline.py static/images/rooms/card_all_collection.jpg \
      doll=140,255,350,494 labubu=396,240,540,494 ...   > templates/_hero_paths.html
Каждый аргумент: id=x0,y0,x1,y1 (рамка вокруг игрушки в пикселях исходного фото).
Результат: словарь SVG-путей в координатах фото + рамки подписей (lx, ty в % от фото)."""
import sys, cv2, numpy as np
from PIL import Image
from rembg import remove, new_session
S=3; OUT=2  # увеличение для точности; выступ контура наружу, px
img=cv2.imread(sys.argv[1]); H,W=img.shape[:2]; sess=new_session('isnet-general-use')
items=[]
for a in sys.argv[2:]:
    k,v=a.split('='); x0,y0,x1,y1=map(int,v.split(',')); m=16
    cx0,cy0,cx1,cy1=max(0,x0-m),max(0,y0-m),min(W,x1+m),min(H,y1+m)
    up=cv2.resize(img[cy0:cy1,cx0:cx1],None,fx=S,fy=S,interpolation=cv2.INTER_CUBIC)
    mk=(np.array(remove(Image.fromarray(cv2.cvtColor(up,cv2.COLOR_BGR2RGB)),session=sess,only_mask=True))>128).astype(np.uint8)*255
    n,lab,st,_=cv2.connectedComponentsWithStats(mk)
    if n>1: mk=np.where(lab==1+np.argmax(st[1:,4]),255,0).astype(np.uint8)
    mk=cv2.morphologyEx(mk,cv2.MORPH_CLOSE,np.ones((7,7),np.uint8))
    mk=cv2.dilate(mk,cv2.getStructuringElement(cv2.MORPH_ELLIPSE,(2*OUT*S+1,)*2))
    c=max(cv2.findContours(mk,cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_NONE)[0],key=cv2.contourArea)
    c=cv2.approxPolyDP(c,1.4,True)[:,0,:]/S+[cx0,cy0]
    d='M'+' L'.join(f'{x:.1f},{y:.1f}' for x,y in c)+'Z'
    items.append((k,d,(c[:,0].min()+c[:,0].max())/2/W*100,c[:,1].min()/H*100))
print('{# Сгенерировано tools/make_outline.py. Фото %dx%d #}'%(W,H))
print('{% set paths = {')
print(',\n'.join(f"  '{k}': '{d}'" for k,d,_,_ in items))
print('} %}')
print('{% set labels = {')
print(',\n'.join(f"  '{k}': [{lx:.1f}, {ty:.1f}]" for k,_,lx,ty in items))
print('} %}')
