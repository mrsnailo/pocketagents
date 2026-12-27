import subprocess as sp,time,xml.etree.ElementTree as ET,re,json
from pathlib import Path
adb=['adb','-s','emulator-5554']
out=Path('docs/ux_audit');out.mkdir(exist_ok=True)
results=[]
def call(*args):return sp.check_output(adb+list(args))
def shell(*args):return call('shell',*map(str,args))
def dump():
 for attempt in range(6):
  dest=f'/sdcard/pocket-audit-{attempt}.xml'
  output=shell('uiautomator','dump',dest).decode()
  if 'dumped to' not in output:
   time.sleep(2);continue
  try:
   root=ET.fromstring(call('exec-out','cat',dest))
   if any("isn't responding" in n.get('text','') for n in root.iter('node')):
    raise AssertionError('Android reported an ANR; inspect diagnostics before retrying')
   if not any(n.get('package')=='com.pocketagents' for n in root.iter('node')):
    time.sleep(2);continue
   labels={n.get('text') for n in root.iter('node')}
   if not {'HOME','CHAT','ASKS','MEMORY','AGENT'}.issubset(labels):
    time.sleep(2);continue
   return root
  except ET.ParseError:time.sleep(2)
 raise AssertionError('No fresh UI hierarchy')
def bounds(n):return list(map(int,re.findall(r'\d+',n.get('bounds'))))
def find(root,text):
 return next(n for n in root.iter('node') if n.get('text')==text)
def tap_text(text):
 root=dump();n=find(root,text);x1,y1,x2,y2=bounds(n);shell('input','tap',(x1+x2)//2,(y1+y2)//2);time.sleep(2)
def nav(root,active):
 parents={c:p for p in root.iter() for c in p}
 cells=[]
 for label in ['HOME','CHAT','ASKS','MEMORY','AGENT']:
  matches=[n for n in root.iter('node') if n.get('text')==label]
  n=matches[-1];tb=bounds(n)
  while n.get('clickable')!='true' and n.get('selected')!='true':n=parents[n]
  x1,y1,x2,y2=bounds(n);cells.append({'label':label,'bounds':[x1,y1,x2,y2],'selected':n.get('selected')=='true'})
  assert x1<=tb[0]<tb[2]<=x2 and y1<=tb[1]<tb[3]<=y2,(label,tb,[x1,y1,x2,y2])
  assert y2-y1>=48,(label,'touch height')
 widths=[c['bounds'][2]-c['bounds'][0] for c in cells]
 assert max(widths)-min(widths)<=1,widths
 assert [c['label'] for c in cells if c['selected']]==[active],cells
 return cells
def capture(name,active):
 root=dump();cells=nav(root,active)
 (out/name).write_bytes(call('exec-out','screencap','-p'))
 results.append({'screenshot':name,'active':active,'tabs':cells})
 print(name,active,'PASS',flush=True)
 return root
capture('01_chat_screen.png','CHAT')
for label,name in [('HOME','02_home_screen.png'),('ASKS','03_asks_screen.png'),('MEMORY','04_memory_screen.png')]:
 tap_text(label);capture(name,label)
shell('input','keyevent',4);time.sleep(2)
capture('06_back_to_chat.png','CHAT')
tap_text('AGENT');capture('05_agent_screen.png','AGENT')
# Reach the editor footer on the short 320 x 640 device.
for _ in range(4):shell('input','swipe',160,500,160,160,900);time.sleep(2)
root=capture('07_agent_controls.png','AGENT')
assert any(n.get('text')=='SAVE AGENT' for n in root.iter('node')),'Save must be reachable'
shell('input','keyevent',4);time.sleep(2)
capture('13_agent_back_to_chat.png','CHAT');results.append({'check':'Android Back: Agent → Chat','passed':True})
# Large system font scaling must keep every label within its own equal-width cell.
original=call('shell','settings','get','system','font_scale').decode().strip()
try:
 shell('settings','put','system','font_scale','1.5');time.sleep(2)
 capture('08_large_font.png','CHAT')
 tap_text('AGENT')
 for _ in range(5):shell('input','swipe',160,500,160,160,900);time.sleep(2)
 root=capture('09_large_font_agent.png','AGENT')
 assert any(n.get('text')=='SAVE AGENT' for n in root.iter('node'))
finally:
 if original=='null':shell('settings','delete','system','font_scale')
 else:shell('settings','put','system','font_scale',original)
 time.sleep(2)
root=dump()
try:nav(root,'CHAT')
except AssertionError:
 shell('input','keyevent',4);time.sleep(2)
# Open the input method; the composer and navigation must remain accessible.
tap_text('TYPE OR STEER');time.sleep(.8)
capture('10_keyboard.png','CHAT')
shell('input','keyevent',4);time.sleep(.5)
# A floating input method may allow Back to finish CHAT, as the root contract permits.
shell('am','start','-n','com.pocketagents/.MainActivity');time.sleep(2)
# Chat identity button must navigate to Agent.
root=dump();candidates=[n for n in root.iter('node') if n.get('text')=='LEAD GEN']
if candidates:
 x1,y1,x2,y2=bounds(candidates[0]);shell('input','tap',(x1+x2)//2,(y1+y2)//2);time.sleep(2);nav(dump(),'AGENT')
 results.append({'check':'Chat agent identity button opens Agent','passed':True})
 shell('input','keyevent',4);time.sleep(.5)
# Verify the health meters and local detail Back handling.
tap_text('HOME');tap_text('DEVICE HEALTH')
root=capture('11_health.png','HOME')
for label in ['SUPERVISOR RSS','RUNTIME RSS']:
 n=find(root,label);x1,y1,x2,y2=bounds(n)
 assert 0<=x1<x2<=320,(label,'clipped meter')
shell('input','keyevent',4);time.sleep(2)
assert any(n.get('text')=='POCKETAGENTS · ON PHONE' for n in dump().iter('node'))
shell('input','keyevent',4);time.sleep(2);nav(dump(),'CHAT')
results.append({'check':'Health details → Back → Home → Back → Chat','passed':True})
# Compare the wider logical prototype size, then restore the physical 320 x 640 setup.
try:
 shell('wm','size','412x892');time.sleep(2)
 capture('12_prototype_size.png','CHAT')
finally:
 shell('wm','size','reset');time.sleep(2)
(out/'verification.json').write_text(json.dumps(results,indent=2)+'\n')
print('Live checks complete',flush=True)
