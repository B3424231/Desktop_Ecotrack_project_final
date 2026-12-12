'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {crc32}=require('node:zlib');
const {test}=require('node:test');
const source=fs.readFileSync(path.join(__dirname,'../firmware/heltec_dual_ir_charge/device_2/device_2.ino'),'utf8');
let code=source.match(/  static uint32_t checksumBytes\([\s\S]*?(?=  bool readEnvelope\()/)[0]
 .replace(/static uint32_t checksumBytes\(const char \*value, size_t length\)/,'function checksumBytes(value,length)')
 .replace(/static uint32_t checksum\(const String &value\)/,'function checksum(value)')
 .replace(/static bool check\(JsonDocument &envelope, const String &encoded\)/,'function check(envelope,encoded)')
 .replace('checksumBytes(encoded.c_str() + first, last - first)','checksumBytes(encoded.slice(first),last-first)')
 .replace(/const char prefix\[\]/g,'const prefix')
 .replace('sizeof(prefix) - 1','prefix.length')
 .replace(/const (?:size_t|int) /g,'const ')
 .replace(/uint32_t crc /g,'let crc ')
 .replace(/for \((?:size_t|int) /g,'for (let ')
 .replace(/\b(\d+)UL\b/g,'$1')
 .replace(/0xedb88320UL/g,'0xedb88320')
 .replace(/crc >> 1/g,'crc >>> 1')
 .replace('return ~crc;','return (~crc) >>> 0;')
 .replace('(int)first','first')
 .replace('envelope["reading"].is<JsonObject>()','isObject(envelope.reading)')
 .replace('envelope["crc"].is<uint32_t>()','isU32(envelope.crc)')
 .replace('envelope["crc"].as<uint32_t>()','envelope.crc')
 .replace('envelope.size()','Object.keys(envelope).length')
 .replace(/value\.c_str\(\)/g,'value')
 .replace(/value\.length\(\)/g,'value.length');
code+='\nthis.api={checksum,check};';
const env=vm.createContext({uint8_t:value=>value.charCodeAt(0),isObject:value=>!!value&&typeof value==='object'&&!Array.isArray(value),isU32:value=>Number.isInteger(value)&&value>=0&&value<=0xffffffff});
vm.runInContext(code,env);
function saved(payload){
 const crc=crc32(Buffer.from(payload));
 const encoded='{"reading":'+payload+',"crc":'+crc+'}';
 return {encoded,envelope:JSON.parse(encoded)};
}
test('firmware CRC matches an independent implementation and the standard vector',()=>{
 assert.equal(env.api.checksum('123456789'),0xcbf43926);
 const sample=saved('{"sequence":1,"battery":3.912345,"report_id":"fixture-1"}');
 assert.equal(env.api.check(sample.envelope,sample.encoded),true);
});
test('saved decimal spelling is validated before parsed values are reformatted',()=>{
 const sample=saved('{"sequence":2,"battery":4.100000,"report_id":"fixture-2"}');
 assert.notEqual(JSON.stringify(sample.envelope.reading),'{"sequence":2,"battery":4.100000,"report_id":"fixture-2"}');
 assert.equal(env.api.check(sample.envelope,sample.encoded),true);
});
test('altered payloads and altered CRCs are rejected',()=>{
 const sample=saved('{"sequence":3,"battery":3.8}');
 assert.equal(env.api.check(JSON.parse(sample.encoded.replace('3.8','3.9')),sample.encoded.replace('3.8','3.9')),false);
 sample.envelope.crc^=1;
 assert.equal(env.api.check(sample.envelope,sample.encoded),false);
});
test('quoted CRC-like strings cannot replace the outer checksum boundary',()=>{
 const sample=saved(JSON.stringify({sequence:4,note:'text ,"crc":123 inside a string',battery:3.9}));
 assert.equal(env.api.check(sample.envelope,sample.encoded),true);
});
test('malformed envelopes and out-of-range checksum types are rejected',()=>{
 const sample=saved('{"sequence":5}');
 for(const crc of [null,-1,4294967296,1.5,'123'])assert.equal(env.api.check({...sample.envelope,crc},sample.encoded),false);
 assert.equal(env.api.check({...sample.envelope,reading:[]},sample.encoded),false);
 assert.equal(env.api.check({...sample.envelope,extra:true},sample.encoded),false);
});
if(process.env.ECOTRACK_OUTBOX_BACKUP_DIR){
 test('all retained hardware records pass the exact-byte validation',()=>{
  const dir=path.join(process.env.ECOTRACK_OUTBOX_BACKUP_DIR,'telemetry');
  const files=fs.readdirSync(dir).filter(name=>name.endsWith('.json'));
  assert.ok(files.length>0);
  for(const name of files){
   const encoded=fs.readFileSync(path.join(dir,name),'utf8'),envelope=JSON.parse(encoded);
   assert.equal(env.api.check(envelope,encoded),true,name);
   assert.equal(envelope.reading.sequence,Number(name.slice(11,21)),name);
  }
  console.log('Validated '+files.length+' original hardware records; no live files or cloud rows modified.');
 });
}

