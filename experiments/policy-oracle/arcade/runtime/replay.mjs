import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { manifest, manifestDigest, json, read, root, sha } from '../corpus.mjs';
import { importReceipt } from '../receipts.mjs';
import { score } from './score.mjs';

function verifyArchiveInputs() {
  assert.equal(sha(read('v1/manifest.json')), manifestDigest, 'case manifest has changed');
  for (const [file, expected] of Object.entries(manifest.files)) {
    // Historical vendor tarballs are archived outside Git; replay links the workspace @pyric/rules build.
    if (file.startsWith('vendor/') && !existsSync(root + file)) continue;
    assert.equal(sha(readFileSync(root + file)), expected, 'stale input: ' + file);
  }
  const stock = read('v1/rules/stock.rules');
  const marker = 'function _games_tictactoe_tictactoe__moveBasics() {\n    return request.auth != null && isPlaying() && isMyTurn() && turnFlipped() && ';
  const once = marker + 'moveIncremented();';
  assert.equal(stock.split(once).length, 2);
  assert.equal(read('v1/rules/hand2.rules'), stock.replace(once, marker + '(request.resource.data.moveCount == resource.data.moveCount + 2);'));
}

const {values} = parseArgs({options:{
  json:{type:'boolean'},modules:{type:'string'},receipt:{type:'string'},
}});
verifyArchiveInputs();
const ledger = json('v1/ledger.json');
assert.equal(ledger.manifestSha256,manifestDigest);
const batches = ['zero','four'].map(batch=>{
  const bytes = read('v1/observations/'+batch+'.json');
  assert.equal(sha(bytes),ledger.observations[batch].normalizedSha256,'observation digest: '+batch);
  const receipt = JSON.parse(bytes);
  assert.equal(receipt.rawSha256,ledger.observations[batch].rawSha256,'original receipt digest: '+batch);
  if(batch==='four' && values.receipt) return importReceipt('four',readFileSync(values.receipt));
  return receipt;
});
const result = score(batches, values.modules);
const originals = result.rows.filter(r=>r.id.startsWith('zero/'));
const oldMatches = originals.filter(r=>r.live===r.mutant).length;
const coverage = result.claims.filter(c=>c.evidenced).length;
const conforming = result.claims.filter(c=>c.conforms).length;
const summary = {
  manifestSha256:manifestDigest,evidenceCoverage:[coverage,result.claims.length],
  conformance:[conforming,coverage],baselineMutationMatches:[oldMatches,originals.length],
  correctDecisions:result.rows.filter(r=>r.ok).length,
  mutationFalseAllows:result.rows.filter(r=>r.live==='DENY' && r.mutant==='ALLOW').length,
  mutationFalseDenials:result.rows.filter(r=>r.live==='ALLOW' && r.mutant==='DENY').length,
};
if(values.json) console.log(JSON.stringify({...summary,...result},null,2));
else {
  console.table(result.rows.map(({id,role,before,after,live,stored,simulated,mutant})=>({id,role,before,after,live,stored,simulated,mutant})));
  console.log('Evidence coverage',summary.evidenceCoverage.join('/'),'| Conformance',summary.conformance.join('/'),
    '| Constant-counter agreement on original writes',summary.baselineMutationMatches.join('/'));
  console.log('Constant-counter false allows',summary.mutationFalseAllows,'| false denials',summary.mutationFalseDenials);
  for(const [name,example] of [['First false allow',result.firstFalseAllow],['First false denial',result.firstFalseDenial]]) {
    console.log(name, JSON.stringify(example?.input ?? null));
  }
}
if(oldMatches!==9 || !result.firstFalseAllow || !result.firstFalseDenial || conforming!==2) process.exitCode=1;
