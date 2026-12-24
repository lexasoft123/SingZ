#!/usr/bin/env python3
"""Compile the committed WP3 capture parser unchanged and feed a native receipt.

This selects the production Capture/parse, counter and error-helper definitions
verbatim, like the native callback policy leaf targets. It needs no GPUI window
or replica parser; source drift either changes the selected code or fails the
explicit boundaries. The fixture is emitted by test_native_voice_helper.py.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import shutil
import time
import tomllib

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('fixture',type=Path)
    parser.add_argument('out',type=Path)
    parser.add_argument('--target-dir',type=Path,default=ROOT/'build/gpui-voice-parser/target')
    parser.add_argument('--helper',type=Path)
    parser.add_argument('--cargo',default='cargo')
    parser.add_argument('--offline',action='store_true')
    args=parser.parse_args(); fixture=args.fixture.resolve(); out=args.out.resolve()
    out.mkdir(parents=True,exist_ok=True)
    if args.helper:
        subprocess.run([os.sys.executable,str(ROOT/'experiments/gpui-player/tests/test_native_voice_helper.py'),str(args.helper.resolve()),str(fixture.parent),'--capture-contract-only'],env=dict(os.environ,SINGZ_MUTE='1'),check=True)
    source=(ROOT/'experiments/gpui-player/src/voice/mod.rs').read_text()
    capture=source[source.index('#[derive(Clone)]\nstruct Capture {'):source.index('impl<H: Helper> Service<H> {')]
    error=source[source.index('pub(super) fn invalid('):source.index('/// Shared across service/helper replacements')]
    protocol=(ROOT/'experiments/gpui-player/src/voice/protocol.rs').read_text()
    counter=protocol[protocol.index('pub fn counter('):protocol.index('\n#[cfg(test)]',protocol.index('pub fn counter('))]
    lock=tomllib.loads((ROOT/'experiments/gpui-player/Cargo.lock').read_text())
    versions={p['name']:p['version'] for p in lock['package'] if p['name'] in ('anyhow','serde_json')}
    (out/'Cargo.toml').write_text('[package]\nname="singz-gpui-capture-protocol-check"\nversion="0.0.0"\nedition="2024"\n[workspace]\n[dependencies]\nanyhow="='+versions['anyhow']+'"\nserde_json={version="='+versions['serde_json']+'",features=["arbitrary_precision","preserve_order"]}\n')
    (out/'src').mkdir(exist_ok=True)
    test=r'''
#[cfg(test)] mod tests {
 use super::*;
 #[test] fn committed_capture_parser_accepts_native_take_receipt() {
  let value:Value=serde_json::from_slice(include_bytes!(FIXTURE)).unwrap();
  let generation=counter(&value,"ownershipGeneration").unwrap();
  let parsed=Capture::parse(&value,generation).unwrap();
  assert!(parsed.rate>0. && parsed.hardware);
  assert_eq!(parsed.first_host,Some(counter(&value,"firstSampleHostNs").unwrap()));
  assert!(parsed.first_host.unwrap()>0 && parsed.last_host>=parsed.first_host.unwrap());
  assert!(parsed.take_frame.unwrap()>0 && parsed.frame_host.unwrap()>0);
  assert_eq!(parsed.reported,value["inputLatencySource"]=="reported");
  assert_eq!(parsed.stable,value["inputLatencyStable"]==true);
  assert!(parsed.input_latency>=0. && !parsed.gap_fault);
 }
}
'''.replace('FIXTURE',json.dumps(str(fixture)))
    (out/'src/lib.rs').write_text('mod production_capture {\nuse serde_json::Value;\ntype Result<T> = anyhow::Result<T>;\n'+error+counter+capture+test+'\n}\n')
    cargo=shutil.which(args.cargo)
    if not cargo: parser.error('cargo is unavailable')
    env=dict(os.environ,CARGO_BUILD_JOBS='4',CARGO_TARGET_DIR=str(args.target_dir.resolve()))
    env['PATH']=str(Path(cargo).parent)+os.pathsep+env.get('PATH','')
    offline=['--offline'] if args.offline else []
    started=time.monotonic()
    subprocess.run([args.cargo,'generate-lockfile',*offline,'--manifest-path',str(out/'Cargo.toml')],env=env,check=True)
    subprocess.run([args.cargo,'test',*offline,'--locked','--manifest-path',str(out/'Cargo.toml')],env=env,check=True)
    receipt=dict(seconds=time.monotonic()-started,captureSourceSha256=hashlib.sha256(capture.encode()).hexdigest(),counterSourceSha256=hashlib.sha256(counter.encode()).hexdigest(),fixture=str(fixture))
    (out/'result.json').write_text(json.dumps(receipt,indent=2)+'\n');print(json.dumps(receipt))

if __name__=='__main__':main()
