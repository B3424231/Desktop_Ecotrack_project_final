from pathlib import Path
import os,re,subprocess,json
r=Path(__file__).resolve().parents[2]; cache=Path(os.environ['ECOTRACK_IR_CATALOG_CACHE']); src=cache/'esphome/esphome/components'
parts={'midea_ir':('MideaIR','MIDEA'),'tcl112':('Tcl112Climate','TCL112AC'),'daikin':('DaikinClimate','DAIKIN'),'gree':('GreeClimate','GREE'),'mitsubishi':('MitsubishiClimate','MITSUBISHI_AC'),'fujitsu_general':('FujitsuGeneralClimate','FUJITSU_AC'),'toshiba':('ToshibaClimate','TOSHIBA_AC'),'whirlpool':('WhirlpoolClimate','WHIRLPOOL_AC')}
tokens=set()
for part in parts:
 tokens.update(re.findall(r'CLIMATE_[A-Z_]+',(src/part/(part+'.h')).read_text(encoding='utf-8')+(src/part/(part+'.cpp')).read_text(encoding='utf-8')))
cpp=(r/'scripts/ir-catalog/irremote.cpp').read_text(encoding='utf-8').split('int main(){')[0]
cpp+='\n#include <optional>\n#include <set>\n#include <array>\n#include <algorithm>\n#include <cmath>\n#include <vector>\n'
cpp+='#define ESP_LOGV(...)\n#define ESP_LOGD(...)\n#define ESP_LOGW(...)\n#define ESP_LOGVV(...)\n#define millis() 0\n'
cpp+='namespace esphome { using std::optional; uint8_t reverse_bits(uint8_t x){return reverseBits(x,8);} float celsius_to_fahrenheit(float x){return x*1.8f+32;} float fahrenheit_to_celsius(float x){return (x-32)/1.8f;} constexpr size_t format_hex_pretty_size(size_t n){return n*3;} void format_hex_pretty_to(char*,size_t,const uint8_t*,size_t,char){} template<class T> T clamp(T a,T b,T c){return std::min(std::max(a,b),c);} namespace climate {\n'
for typ,prefix in [('ClimateMode','MODE'),('ClimateFanMode','FAN'),('ClimateSwingMode','SWING'),('ClimatePreset','PRESET')]:
 names=sorted(x for x in tokens if x.startswith('CLIMATE_'+prefix+'_'))
 cpp+='enum '+typ+'{'+','.join(names)+'};\n'
cpp+='struct ClimateFanModeMask { constexpr ClimateFanModeMask(std::initializer_list<ClimateFanMode>) {} };\n'
cpp+='} namespace remote_base { struct RemoteTransmitData { std::vector<int> raw; int frequency=0; void reserve(int n){raw.reserve(n);} void set_carrier_frequency(int f){frequency=f;} void mark(int v){if(v)raw.push_back(v);} void space(int v){if(v)raw.push_back(-v);} void item(int m,int s){mark(m);space(s);} }; struct Tx { RemoteTransmitData data; RemoteTransmitData *get_data(){return &data;} void perform(); }; struct Transmitter { Tx transmit(){return Tx{};} }; inline RemoteTransmitData sent; void Tx::perform(){sent=data;} } namespace climate_ir { struct ClimateIR { std::set<climate::ClimateMode> modes_{climate::CLIMATE_MODE_HEAT,climate::CLIMATE_MODE_COOL}; climate::ClimateMode mode=climate::CLIMATE_MODE_COOL; float target_temperature=24; std::optional<climate::ClimateFanMode> fan_mode=climate::CLIMATE_FAN_AUTO; climate::ClimateSwingMode swing_mode=climate::CLIMATE_SWING_OFF; std::optional<climate::ClimatePreset> preset=climate::CLIMATE_PRESET_NONE; remote_base::Transmitter transmitter; remote_base::Transmitter *transmitter_=&transmitter; }; } }\n'
def defs(s,cls):
 pattern=re.compile(r'^(?:void|bool|uint8_t|uint16_t) '+cls+r'::(\w+)\([^;]*?\)(?: const)?\s*\{',re.M)
 result=[]
 for m in pattern.finditer(s):
  start=m.end(); depth=1; i=start
  while depth:
   if s[i]=='{':depth+=1
   if s[i]=='}':depth-=1
   i+=1
  result.append((m.group(1),s[m.start():i],s[m.start():m.end()-1].strip()))
 return result
fields={
'midea_ir':'bool fahrenheit_=false; bool swing_=false; bool boost_=false;',
'gree':'Model model_=GREE_GENERIC; uint8_t mode_bits_=GREE_MODE_BIT_LIGHT;',
'mitsubishi':'SetFanMode fan_mode_=MITSUBISHI_FAN_3L; HorizontalDirection default_horizontal_direction_=HORIZONTAL_DIRECTION_MIDDLE; VerticalDirection default_vertical_direction_=VERTICAL_DIRECTION_AUTO;',
'fujitsu_general':'bool power_=false;',
'toshiba':'float temperature_min_(){return 17;} float temperature_max_(){return 30;}',
'whirlpool':'bool powered_on_assumed=true; bool send_swing_cmd_=false; uint32_t last_transmit_time_=0; Model model_=MODEL_DG11J1_3A; float temperature_min_(){return 18;} float temperature_max_(){return 32;}'
}
mh=(src/'remote_base/midea_protocol.h').read_text(encoding='utf-8')
mdata=mh[mh.index('class MideaData'):mh.index('class MideaProtocol')]
ms=(src/'remote_base/midea_protocol.cpp').read_text(encoding='utf-8')
start=ms.index('static const int32_t');end=ms.index('static bool decode_data')
mbody=ms[start:end]
cpp+='\nnamespace esphome::remote_base {\n'+mdata+'\nstruct MideaProtocol {void encode(RemoteTransmitData*,const MideaData&);};\n'+mbody+'\n}\n'
mh=(src/'midea_ir/midea_data.h').read_text(encoding='utf-8')
cpp+=mh[mh.index('namespace esphome::midea_ir'):]+'\n'

for part,(cls,proto) in parts.items():
 h=(src/part/(part+'.h')).read_text(encoding='utf-8'); s=(src/part/(part+'.cpp')).read_text(encoding='utf-8')
 prefix=h[h.index('namespace esphome::'+part+' {')+len('namespace esphome::'+part+' {'):h.index('class '+cls)]
 prefix='\n'.join(x for x in prefix.splitlines() if not x.startswith('#include'))
 body=s[s.index('namespace esphome::'+part+' {')+len('namespace esphome::'+part+' {'):]
 constants=body[:body.index('void '+cls+'::') if 'void '+cls+'::' in body else body.index(cls+'::'+cls)]
 # Whirlpool constructor appears before transmit_state and must not be copied.
 if cls+'::'+cls in constants: constants=constants[:constants.index(cls+'::'+cls)]
 if part=='toshiba': constants=constants[:constants.index('// RAC-PT1411HWRU temperature code')]
 methods=[]
 for name,definition,signature in defs(s,cls):
  if name in ['control','on_midea_','on_receive','parse_state_frame_','setup','set_model','set_mode_bit','decode_'] or name.startswith(('is_valid_','compare_','process_')):continue
  if part=='toshiba' and name not in ['transmit_generic_','encode_']:continue
  methods.append((name,definition,signature))
 cpp+='\nnamespace esphome::'+part+' {\n'+prefix+'\n'+constants+'\nstruct '+cls+' : climate_ir::ClimateIR {\n'
 for name,definition,signature in methods: cpp+=signature.replace(cls+'::','')+';\n'
 cpp+=fields.get(part,'')+'\n};\n'
 for _,definition,_ in methods: cpp+=definition+'\n'
 cpp+='}\n'
cpp=cpp.replace('if (!rx.decode(&tx.capture) || typeToString(tx.capture.decode_type) != protocol) {', r'''bool decoded = rx.decode(&tx.capture);
  // ESPHome Daikin omits IRremote's optional five-zero leader. Verify its
  // three byte sections directly without adding a leader to the displayed raw frame.
  if (std::string(protocol) == "DAIKIN" && !decoded) {
    int pos=0, count=0;
    bool valid=true;
    for (int length: {8,8,19}) {
      valid &= tx.output[pos++]==3360 && tx.output[pos++]==1760;
      for (int byte=0;byte<length;byte++) {
        uint8_t value=0;
        for (int bit=0;bit<8;bit++) {
          valid &= tx.output[pos++]==520;
          auto space=tx.output[pos++];
          valid &= space==360 || space==1370;
          if (space==1370)value|=1<<bit;
        }
        tx.capture.state[count++]=value;
      }
      valid &= tx.output[pos++]==520;
      if (length!=19) valid &= tx.output[pos++]==32300;
    }
    valid &= pos==tx.last+1 && IRDaikinESP::validChecksum(tx.capture.state,35);
    decoded=valid;tx.capture.decode_type=DAIKIN;tx.capture.bits=280;
  }
  if (!decoded || typeToString(tx.capture.decode_type) != protocol) {''')

cpp+='int main(){for(int temp:{18,24,28}){\n'
for part,(cls,proto) in parts.items():
 method='transmit_generic_' if part=='toshiba' else 'transmit_state'
 cpp+='{ esphome::'+part+'::'+cls+' ac; ac.target_temperature=temp; ac.'+method+'(); auto &data=esphome::remote_base::sent; if(!data.raw.empty() && data.raw.back()<0) data.raw.pop_back(); IRsendTest tx(0); tx.last=data.raw.size()-1; for(int i=0;i<data.raw.size();i++){tx.output[i]=std::abs(data.raw[i]); tx.freq[i]=data.frequency;} emit("'+proto+'",temp,tx); }\n'
cpp+='}}\n'
(cache/'esphome-catalog.cpp').write_text(cpp)
lib=Path(os.environ['ECOTRACK_IRREMOTE_ROOT'])
zig=Path(os.environ['ECOTRACK_IR_COMPILER'])
protos=list(json.loads((r/'config/ac-capabilities.json').read_text(encoding='utf-8'))['protocols'])+['MITSUBISHI112','HITACHI_AC1']
flags=['-DUNIT_TEST','-D_IR_ENABLE_DEFAULT_=false']+['-D'+kind+'_'+p+'=true' for p in protos for kind in ['SEND','DECODE']]
p=subprocess.run([str(zig),'c++','-std=c++17','-O0']+flags+['-I'+str(lib/'src'),'-I'+str(lib/'test'),'-c',str(cache/'esphome-catalog.cpp'),'-o',str(cache/'esphome-catalog.obj')],capture_output=True,text=True)
print(p.stderr[-8000:],flush=True)
if p.returncode:raise SystemExit(p.returncode)
objs=[str(p) for p in cache.glob('*.obj') if p.name not in ['irremote.obj','esphome-catalog.obj']]
p=subprocess.run([str(zig),'c++']+objs+[str(cache/'esphome-catalog.obj'),'-o',str(cache/'esphome-catalog.exe')],capture_output=True,text=True)
print(p.stderr[-3000:],flush=True)
if p.returncode:raise SystemExit(p.returncode)
p=subprocess.run([str(cache/'esphome-catalog.exe')],capture_output=True,text=True)
(cache/'esphome-frames.txt').write_text(p.stdout); print(p.stderr); print('ESPHome frames',len(p.stdout.splitlines()));
if p.returncode: raise SystemExit(p.returncode)
