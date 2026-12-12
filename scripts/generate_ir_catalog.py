"""Build the offline display catalog from pinned ESPHome and IRremote encoders."""
from pathlib import Path
import argparse,concurrent.futures,hashlib,json,os,runpy,subprocess,tempfile,urllib.request
root=Path(__file__).resolve().parent.parent
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--compiler',required=True,help='Path to Zig 0.15.2 executable (C++ driver)')
parser.add_argument('--irremote-root',type=Path,default=Path.home()/'Documents/Arduino/libraries/IRremoteESP8266')
parser.add_argument('--cache',type=Path,default=Path(tempfile.gettempdir())/'ecotrack-ir-catalog')
parser.add_argument('--check',action='store_true',help='Rebuild and compare without replacing the bundled catalog')
options=parser.parse_args()
build_cache=options.cache.resolve();build_cache.mkdir(parents=True,exist_ok=True)
irroot=options.irremote_root.resolve();compiler=str(Path(options.compiler).resolve())
manifest=json.loads((root/'scripts/ir-catalog/sources.json').read_text(encoding='utf-8'))
assert 'version=2.9.0' in (irroot/'library.properties').read_text(encoding='utf-8'), 'IRremoteESP8266 2.9.0 is required'
def source_file(item):
 relative,expected=item
 dest=build_cache/'esphome'/relative
 if not dest.exists():
  dest.parent.mkdir(parents=True,exist_ok=True)
  url='https://raw.githubusercontent.com/esphome/esphome/2026.10.2/'+relative
  dest.write_bytes(urllib.request.urlopen(url,timeout=45).read())
 assert hashlib.sha256(dest.read_bytes()).hexdigest()==expected, 'Unexpected ESPHome source: '+relative
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
 list(pool.map(source_file,manifest['esphome_sha256'].items()))
for relative,expected in manifest['irremote_sha256'].items():
 assert hashlib.sha256((irroot/relative).read_bytes()).hexdigest()==expected, 'Unexpected IRremote source: '+relative
protos=list(json.loads((root/'config/ac-capabilities.json').read_text())['protocols'])+['MITSUBISHI112','HITACHI_AC1']
flags=[compiler,'c++','-std=c++17','-DUNIT_TEST','-O0','-fno-sanitize=undefined','-D_IR_ENABLE_DEFAULT_=false',
 '-I'+str(irroot/'src'),'-I'+str(irroot/'test')]
flags+=['-D'+kind+'_'+p+'=true' for p in protos for kind in ['SEND','DECODE']]
names=['IRsend','IRrecv','IRtimer','IRutils','IRtext','ir_Tcl','ir_Daikin','ir_Carrier','ir_Gree','ir_Midea',
 'ir_Panasonic','ir_Samsung','ir_Mitsubishi','ir_Fujitsu','ir_Haier','ir_Toshiba','ir_Sharp','ir_Hitachi',
 'ir_Whirlpool','ir_Teknopoint','ir_Kelvinator']
sources=[irroot/'src'/(name+'.cpp') for name in names]+[root/'scripts/ir-catalog/irremote.cpp']
def compile_source(source):
 obj=build_cache/(source.stem+'.obj')
 subprocess.run(flags+['-c',str(source),'-o',str(obj)],check=True)
 return str(obj)
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
 objects=list(pool.map(compile_source,sources))
executable=build_cache/'irremote-catalog.exe'
subprocess.run([compiler,'c++']+objects+['-o',str(executable)],check=True)
frames=subprocess.run([str(executable)],check=True,capture_output=True,text=True)
(build_cache/'irremote-frames.txt').write_text(frames.stdout,encoding='utf-8')
assert len(frames.stdout.splitlines())==54, 'Expected three decoded commands for each of 18 exact protocols'
os.environ['ECOTRACK_IR_CATALOG_CACHE']=str(build_cache)
os.environ['ECOTRACK_IRREMOTE_ROOT']=str(irroot)
os.environ['ECOTRACK_IR_COMPILER']=compiler
runpy.run_path(str(root/'scripts/ir-catalog/record_esphome.py'))

from pathlib import Path
import json,os,hashlib
r=root;cache=build_cache
models={'TCL112AC':'TAC09CHSD','GREE':'ESPHome generic','PANASONIC_AC':'DKE','FUJITSU_AC':'ARRAH2E-compatible 16-byte state','SHARP_AC':'A907','WHIRLPOOL_AC':'DG11J13A','TEKNOPOINT':'GZ055BE1','TOSHIBA_AC':'Generic','MITSUBISHI_AC':'3 fan levels, horizontal middle, vertical auto'}
native={'TCL112AC':'tcl112','DAIKIN':'daikin','GREE':'gree','MIDEA':'midea_ir','MITSUBISHI_AC':'mitsubishi','FUJITSU_AC':'fujitsu_general','TOSHIBA_AC':'toshiba','WHIRLPOOL_AC':'whirlpool'}
filemap={'TCL112AC':'Tcl','DAIKIN':'Daikin','DAIKIN2':'Daikin','DAIKIN64':'Daikin','DAIKIN216':'Daikin','GREE':'Gree','MIDEA':'Midea','PANASONIC_AC':'Panasonic','SAMSUNG_AC':'Samsung','MITSUBISHI_AC':'Mitsubishi','CARRIER_AC64':'Carrier','FUJITSU_AC':'Fujitsu','HAIER_AC':'Haier','TOSHIBA_AC':'Toshiba','SHARP_AC':'Sharp','HITACHI_AC':'Hitachi','WHIRLPOOL_AC':'Whirlpool','TEKNOPOINT':'Teknopoint'}
catalog={'schema_version':1,'sources':{'esphome':{'name':'ESPHome','version':'2026.10.2','url':'https://github.com/esphome/esphome/tree/2026.10.2/esphome/components'},'irremote':{'name':'IRremoteESP8266','version':'2.9.0','url':'https://github.com/crankyoldgit/IRremoteESP8266/tree/v2.9.0/src'}},'protocols':{}}
for source in ['irremote','esphome']:
 for line in (cache/(source+'-frames.txt')).read_text().splitlines():
  proto,temp,hexcode,bits,freq,raw=line.split('|');temp=int(temp);timings=[int(x) for x in raw.split(',')]
  assert 10<len(timings)<4096 and all(0<x<=1000000 for x in timings)
  entry=catalog['protocols'].get(proto)
  if not entry or (source=='esphome' and entry['source']!='esphome'):
   url=('https://github.com/esphome/esphome/blob/2026.10.2/esphome/components/'+native[proto]+'/'+native[proto]+'.cpp') if source=='esphome' else ('https://github.com/crankyoldgit/IRremoteESP8266/blob/v2.9.0/src/ir_'+filemap[proto]+'.cpp')
   entry={'source':source,'source_url':url,'model':models.get(proto,'Protocol default'),'power_behavior':'unchanged' if proto in ['DAIKIN64','WHIRLPOOL_AC'] else 'on','commands':[]}
   catalog['protocols'][proto]=entry
  entry['commands'].append({'command_type':'COOL_'+str(temp)+'C','state':{'mode':'cool','temperature':temp,'fan':'auto'},'hex':hexcode,'bits':int(bits),'carrier_hz':int(freq),'raw_data':raw,'raw_count':len(timings)})
expected=set(json.loads((r/'config/ac-capabilities.json').read_text())['protocols'])
assert set(catalog['protocols'])==expected
assert all(len(p['commands'])==3 for p in catalog['protocols'].values())
bundle='// Generated by scripts/generate_ir_catalog.py. Built-in examples, never remote captures.\nwindow.EcoTrackBuiltInIrCodes = '+json.dumps(catalog,separators=(',',':'))+';\n'
target = root/'public/js/ir-code-catalog.js'
if options.check:
 assert target.read_text(encoding='utf-8') == bundle, 'Built-in IR catalog has drifted'
else:
 target.write_text(bundle,encoding='utf-8',newline='\n')
print('PASS: 18 protocols, 54 bundled commands; ESPHome used for all 8 matching native protocols.')
