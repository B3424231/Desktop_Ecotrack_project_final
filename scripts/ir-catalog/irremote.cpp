// Generates library frames offline; no hardware is addressed.
#include <iostream>
#include <iomanip>
#include "IRsend_test.h"
#include "IRutils.h"
#include "ir_Tcl.h"
#include "ir_Daikin.h"
#include "ir_Carrier.h"
#include "ir_Gree.h"
#include "ir_Midea.h"
#include "ir_Panasonic.h"
#include "ir_Samsung.h"
#include "ir_Mitsubishi.h"
#include "ir_Fujitsu.h"
#include "ir_Haier.h"
#include "ir_Toshiba.h"
#include "ir_Sharp.h"
#include "ir_Hitachi.h"
#include "ir_Whirlpool.h"
void emit(const char* protocol, int temp, IRsendTest &tx) {
  tx.makeDecodeResult();
  IRrecv rx(0);
  if (!rx.decode(&tx.capture) || typeToString(tx.capture.decode_type) != protocol) {
    std::cerr << "Exact decode failed: " << protocol << " decoded " << typeToString(tx.capture.decode_type) << std::endl;
    exit(1);
  }
  std::cout << protocol << "|" << temp << "|" << resultToHexidecimal(&tx.capture) << "|" << tx.capture.bits << "|" << tx.freq[0] << "|";
  for (int i=0;i<=tx.last;i++) { if(i) std::cout << ","; std::cout << tx.output[i]; }
  std::cout << std::endl;
}
int main(){
  for(int temp: {18,24,28}) {
{ IRTcl112Ac ac(0); ac.setModel(TAC09CHSD); ac.setPower(true); ac.setMode(kTcl112AcCool); ac.setFan(kTcl112AcFanAuto); ac.setTemp(temp); ac.send(0); emit("TCL112AC",temp,ac._irsend); }
{ IRDaikinESP ac(0); ac.setPower(true); ac.setMode(kDaikinCool); ac.setFan(kDaikinFanAuto); ac.setTemp(temp); ac.send(0); emit("DAIKIN",temp,ac._irsend); }
{ IRDaikin2 ac(0); ac.setPower(true); ac.setMode(kDaikinCool); ac.setFan(kDaikinFanAuto); ac.setTemp(temp); ac.send(0); emit("DAIKIN2",temp,ac._irsend); }
{ IRDaikin64 ac(0); ac.setPowerToggle(false); ac.setMode(kDaikin64Cool); ac.setFan(kDaikin64FanAuto); ac.setTemp(temp); ac.send(0); emit("DAIKIN64",temp,ac._irsend); }
{ IRDaikin216 ac(0); ac.setPower(true); ac.setMode(kDaikinCool); ac.setFan(kDaikinFanAuto); ac.setTemp(temp); ac.send(0); emit("DAIKIN216",temp,ac._irsend); }
{ IRGreeAC ac(0); ac.setModel(YAW1F); ac.setPower(true); ac.setMode(kGreeCool); ac.setFan(kGreeFanAuto); ac.setTemp(temp); ac.send(0); emit("GREE",temp,ac._irsend); }
{ IRMideaAC ac(0); ac.setPower(true); ac.setMode(kMideaACCool); ac.setFan(kMideaACFanAuto); ac.setTemp(temp); ac.send(0); emit("MIDEA",temp,ac._irsend); }
{ IRPanasonicAc ac(0); ac.setModel(kPanasonicDke); ac.setPower(true); ac.setMode(kPanasonicAcCool); ac.setFan(kPanasonicAcFanAuto); ac.setTemp(temp); ac.send(0); emit("PANASONIC_AC",temp,ac._irsend); }
{ IRSamsungAc ac(0); ac.setPower(true); ac.setMode(kSamsungAcCool); ac.setFan(kSamsungAcFanAuto); ac.setTemp(temp); ac.send(0); emit("SAMSUNG_AC",temp,ac._irsend); }
{ IRMitsubishiAC ac(0); ac.setPower(true); ac.setMode(kMitsubishiAcCool); ac.setFan(kMitsubishiAcFanAuto); ac.setTemp(temp); ac.send(0); emit("MITSUBISHI_AC",temp,ac._irsend); }
{ IRCarrierAc64 ac(0); ac.setPower(true); ac.setMode(kCarrierAc64Cool); ac.setFan(kCarrierAc64FanAuto); ac.setTemp(temp); ac.send(0); emit("CARRIER_AC64",temp,ac._irsend); }
{ IRFujitsuAC ac(0); ac.setModel(ARRAH2E); ac.setPower(true); ac.setMode(kFujitsuAcModeCool); ac.setFanSpeed(kFujitsuAcFanAuto); ac.setTemp(temp); ac.send(0); emit("FUJITSU_AC",temp,ac._irsend); }
{ IRHaierAC ac(0); ac.setMode(kHaierAcCool); ac.setFan(kHaierAcFanAuto); ac.setCommand(kHaierAcCmdOn); ac.setTemp(temp); ac.setCommand(kHaierAcCmdOn); ac.send(0); emit("HAIER_AC",temp,ac._irsend); }
{ IRToshibaAC ac(0); ac.setPower(true); ac.setMode(kToshibaAcCool); ac.setFan(kToshibaAcFanAuto); ac.setTemp(temp); ac.send(0); emit("TOSHIBA_AC",temp,ac._irsend); }
{ IRSharpAc ac(0); ac.setModel(A907); ac.setPower(true,false); ac.setMode(kSharpAcCool); ac.setFan(kSharpAcFanAuto); ac.setTemp(temp); ac.setPower(true,false); ac.send(0); emit("SHARP_AC",temp,ac._irsend); }
{ IRHitachiAc ac(0); ac.setPower(true); ac.setMode(kHitachiAcCool); ac.setFan(kHitachiAcFanAuto); ac.setTemp(temp); ac.send(0); emit("HITACHI_AC",temp,ac._irsend); }
{ IRWhirlpoolAc ac(0); ac.setModel(DG11J13A); ac.setPowerToggle(false); ac.setMode(kWhirlpoolAcCool); ac.setFan(kWhirlpoolAcFanAuto); ac.setTemp(temp); ac.send(0); emit("WHIRLPOOL_AC",temp,ac._irsend); }
{ IRTcl112Ac ac(0); ac.setModel(GZ055BE1); ac.setPower(true); ac.setMode(kTcl112AcCool); ac.setFan(kTcl112AcFanAuto); ac.setTemp(temp); ac._irsend.sendTeknopoint(ac.getRaw(), kTcl112AcStateLength, 0); emit("TEKNOPOINT",temp,ac._irsend); }
}}
