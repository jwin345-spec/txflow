/**
 * Walks through the failure modes txflow exists for, on the simulated chain:
 * a send that times out after the node accepted it, a node restart that empties the mempool,
 * and a reorg. Run with `npm run example`.
 */
import { MemoryTxStore, TxManager } from '../src/index.js';
import type { Address } from '../src/index.js';
import { SimulatedChain } from '../src/testing/index.js';

const SENDER = '0x00000000000000000000000000000000000a11ce' as Address;
const RECIPIENT = '0x00000000000000000000000000000000000000ff' as Address;

const chain = new SimulatedChain();
const signer = chain.createSigner(SENDER);
const manager = new TxManager({
  store: new MemoryTxStore(),
  client: chain.client,
  signers: [signer],
  chainId: chain.chainId,
  confirmations: 3,
});

manager.on('reorg', ({ record }) => {
  console.log(`  reorg: ${record.id.slice(0, 8)} is back to ${record.state}`);
});

const step = (label: string) => {
  console.log(`\n${label}`);
};

step('1. Broadcast reaches the node, but the RPC response times out');
chain.injectFault('sendRawTransaction', { kind: 'timeout', afterEffect: true });
const tx = await manager.send({ to: RECIPIENT, value: 10n ** 16n, metadata: { claimId: 'demo' } });
manager.subscribe(tx.id, (record) => {
  console.log(
    `  [ui] v${record.version} ${record.state.padEnd(9)} confirmations=${record.confirmations}` +
      (record.lastError ? ` lastError="${record.lastError}"` : ''),
  );
});
await new Promise((resolve) => setImmediate(resolve));
console.log(
  `  signatures: ${signer.signCount}, sendRawTransaction calls: ${chain.callCount('sendRawTransaction')}`,
);

step('2. The RPC node restarts and forgets its mempool');
chain.clearMempool();
await manager.tick();

step('3. Mined in block 1');
chain.mine();
await manager.tick();

step('4. Block 1 is reorged out and replaced');
chain.reorg(1);
chain.mine();
await manager.tick();

step('5. Two more blocks');
chain.mine(2);
await manager.tick();

const final = await manager.get(tx.id);
console.log(
  `\nFinal: ${final?.state}; signed ${signer.signCount}x; ` +
    `mined copies: ${chain.minedTransactions(SENDER).length}`,
);
