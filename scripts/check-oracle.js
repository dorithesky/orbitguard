// Read the Reflector SEP-40 XLM/USD quote the policy depends on.
//
//   node scripts/check-oracle.js
import { rpc, Contract, Networks, Account, Keypair, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { NETWORK, REFLECTOR_CEX } from '../sdk/client.js';

const server = new rpc.Server(NETWORK.rpcUrl);
const account = new Account(Keypair.random().publicKey(), '0');
const contract = new Contract(REFLECTOR_CEX);
const asset = (await import('../sdk/scval.js')).oracleAssetOther('XLM');

const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(contract.call('lastprice', asset))
  .setTimeout(30)
  .build();

const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) {
  console.error('oracle call failed:', sim.error);
  process.exit(1);
}
const quote = scValToNative(sim.result.retval);
const decimals = 14;
const price = Number(quote.price) / 10 ** decimals;
const age = Math.floor(Date.now() / 1000) - Number(quote.timestamp);
console.log(`Reflector ${REFLECTOR_CEX}`);
console.log(`  XLM/USD  $${price.toFixed(6)}   quote ${age}s old (${quote.timestamp})`);
console.log(`  1 USD    ${(1 / price).toFixed(6)} XLM`);
