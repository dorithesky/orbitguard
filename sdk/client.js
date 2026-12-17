// OrbitGuard JS client: the same code powers the CLI, the demo script and the
// dashboard, so a policy check looks identical in all three places.
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  authorizeEntry,
  inspectAuthEntry,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import * as enc from './scval.js';

export const NETWORK = {
  passphrase: Networks.TESTNET,
  rpcUrl: 'https://soroban-testnet.stellar.org',
  horizonUrl: 'https://horizon-testnet.stellar.org',
  friendbot: 'https://friendbot.stellar.org',
  explorer: 'https://stellar.expert/explorer/testnet',
};

/** Native XLM wrapped as a Stellar Asset Contract — the vault's token. */
export const NATIVE_SAC = Asset.native().contractId(NETWORK.passphrase);
/** Reflector "Pulse" CEX/DEX feed on testnet (SEP-40, 14 decimals). */
export const REFLECTOR_CEX = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63';
/** 1 XLM = 10^7 stroops. */
export const XLM = (amount) => BigInt(Math.round(Number(amount) * 1e7));
/** micro-USD amount, e.g. usd(1.5) === 1_500_000n */
export const usd = (amount) => BigInt(Math.round(Number(amount) * 1e6));

export const toXlm = (stroops) => Number(BigInt(stroops)) / 1e7;
export const toUsd = (micro) => Number(BigInt(micro)) / 1e6;

const ERROR_NAMES = {
  1: 'NotInitialized',
  2: 'AlreadyInitialized',
  3: 'Unauthorized',
  4: 'Paused',
  5: 'PolicyExpired',
  6: 'MerchantNotAllowed',
  7: 'AmountNotPositive',
  8: 'OverPerTxCap',
  9: 'OverDailyCap',
  10: 'NeedsOwnerApproval',
  11: 'VelocityLimit',
  12: 'StaleOracle',
  13: 'NoPrice',
  14: 'InsufficientVaultBalance',
  15: 'BadPolicy',
};

export const verdictLabel = (code) => {
  if (code === 0) return 'ALLOW';
  if (code === 10) return 'NEEDS_OWNER_APPROVAL';
  return ERROR_NAMES[code] ?? `UNKNOWN_${code}`;
};

export class OrbitGuard {
  constructor(contractId, { rpcUrl = NETWORK.rpcUrl, allowHttp = false } = {}) {
    this.contractId = contractId;
    this.server = new rpc.Server(rpcUrl, { allowHttp });
    this.contract = new Contract(contractId);
  }

  // ------------------------------------------------------------ read paths

  /** Simulate a read-only call and decode its result. */
  async read(method, ...args) {
    const account = await this._sourceAccount();
    const tx = new TransactionBuilder(account, {
      fee: '1000000',
      networkPassphrase: NETWORK.passphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
    return scValToNative(sim.result.retval);
  }

  async snapshot() {
    return this.read('snapshot');
  }

  async policy() {
    return this.read('policy');
  }

  async receipts() {
    return this.read('recent_receipts');
  }

  async preview(merchant, amountStroops) {
    const p = await this.read('preview', enc.address(merchant), enc.i128(amountStroops));
    return { ...p, verdictLabel: verdictLabel(p.verdict) };
  }

  // ----------------------------------------------------------- write paths

  /**
   * Submit a contract call and wait for it. Throws `ContractError` when the
   * transaction lands but the contract rejects it (e.g. a policy violation).
   */
  async invoke(signers, method, ...args) {
    const keys = (Array.isArray(signers) ? signers : [signers]).map((s) => this._keypair(s));
    const source = keys[0];
    const account = await this.server.getAccount(source.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: '2000000',
      networkPassphrase: NETWORK.passphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new ContractError(previewErrorFromSimulation(sim), sim.error);
    }
    // Multi-party auth (e.g. pay_escalated needs the agent *and* the owner):
    // simulation returns the entries, each owner key signs its own entry, and
    // the operation is rebuilt with the signed auth attached.
    const builder = rpc.assembleTransaction(tx, sim);
    const simAuth = sim.result?.auth ?? [];
    const needsAddressAuth = simAuth.some((e) => inspectAuthEntry(e).address);
    let prepared;
    if (needsAddressAuth) {
      const { sequence } = await this.server.getLatestLedger();
      const auth = await Promise.all(
        simAuth.map(async (entry) => {
          const who = inspectAuthEntry(entry).address;
          const key = who && keys.find((k) => k.publicKey() === who);
          if (!key) return entry;
          return authorizeEntry(entry, key, sequence + 120, NETWORK.passphrase);
        })
      );
      const op = tx.operations[0];
      prepared = builder
        .clearOperations()
        .addOperation(Operation.invokeHostFunction({ source: op.source, func: op.func, auth }))
        .build();
    } else {
      prepared = builder.build();
    }
    // Only the transaction source signs the envelope; every other party signs
    // its own Soroban authorization entry above (an extra envelope signature
    // makes the network reject the tx with `tx_bad_auth_extra`).
    prepared.sign(keys[0]);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new ContractError(null, JSON.stringify(sent.errorResult?.toXDR?.('base64') ?? sent));
    }
    const txInfo = await this._poll(sent.hash);
    return this._decodeTx(txInfo, method);
  }

  /**
   * Send a call that we expect the contract to reject, to produce a real
   * on-chain FAILED transaction as evidence. A read-only simulation of an
   * allowed call seeds the footprint (same storage keys are touched), so the
   * denial is executed by the network instead of being filtered by simulation.
   */
  /**
   * Evaluate a call the contract is expected to reject. Soroban RPC runs the
   * same host code during simulation as during execution, so the returned
   * error is the real on-chain verdict (and is reproduced by `stellar contract
   * invoke --send=no`). No state is written.
   */
  async invokeExpectingFailure(signer, method, ...args) {
    const source = this._keypair(Array.isArray(signer) ? signer[0] : signer);
    const account = await this.server.getAccount(source.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: '2000000',
      networkPassphrase: NETWORK.passphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      return {
        simulatedError: sim.error,
        code: previewErrorFromSimulation(sim),
        hash: null,
      };
    }
    throw new Error(`${method} was allowed, expected a rejection`);
  }

  async pay(agent, merchant, amount, memo) {
    return this.invoke(agent, 'pay', enc.address(agent.publicKey()), enc.address(merchant), enc.i128(amount), enc.string(memo));
  }

  async payEscalated(agent, owner, merchant, amount, memo) {
    return this.invoke(
      [agent, owner],
      'pay_escalated',
      enc.address(agent.publicKey()),
      enc.address(owner.publicKey()),
      enc.address(merchant),
      enc.i128(amount),
      enc.string(memo)
    );
  }

  // -------------------------------------------------------------- internals

  async _sourceAccount() {
    // A read-only simulation needs a source account with a sequence number;
    // a throwaway one is enough because nothing is signed or submitted.
    const probe = Keypair.random();
    return new Account(probe.publicKey(), '0');
  }

  _keypair(signer) {
    if (typeof signer === 'string') return Keypair.fromSecret(signer);
    return signer;
  }

  async _poll(hash, attempts = 30) {
    for (let i = 0; i < attempts; i++) {
      const info = await this.server.getTransaction(hash);
      if (info.status !== 'NOT_FOUND') return info;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`transaction ${hash} not confirmed`);
  }

  _decodeTx(txInfo, method) {
    const hash = txInfo.txHash ?? txInfo.hash;
    if (txInfo.status !== 'SUCCESS') {
      throw new ContractError(null, `transaction ${txInfo.status}`, hash);
    }
    const value = txInfo.returnValue ? scValToNative(txInfo.returnValue) : null;
    return { hash, value, ledger: txInfo.ledger, method };
  }
}

export class ContractError extends Error {
  constructor(code, detail, hash) {
    super(`contract rejected: ${code ? verdictLabel(code) : detail}`);
    this.name = 'ContractError';
    this.code = code;
    this.detail = detail;
    this.hash = hash;
  }
}

function previewErrorFromSimulation(sim) {
  const text = String(sim.error ?? '');
  const match = text.match(/Error\(Contract, #(\d+)\)/);
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------- low level

/** Upload + deploy helper used by scripts/deploy.js. */
export class Deployer {
  constructor(keypair, { rpcUrl = NETWORK.rpcUrl } = {}) {
    this.keypair = keypair;
    this.server = new rpc.Server(rpcUrl);
  }

  async submit(operation) {
    const account = await this.server.getAccount(this.keypair.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: '10000000',
      networkPassphrase: NETWORK.passphrase,
    })
      .addOperation(operation)
      .setTimeout(120)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(this.keypair);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw new Error(JSON.stringify(sent.errorResult ?? sent));
    for (let i = 0; i < 30; i++) {
      const info = await this.server.getTransaction(sent.hash);
      if (info.status !== 'NOT_FOUND') {
        if (info.status !== 'SUCCESS') throw new Error(`deploy tx ${info.status}`);
        return info;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('deploy transaction not confirmed');
  }

  async uploadWasm(wasmBytes) {
    const info = await this.submit(Operation.uploadContractWasm({ wasm: wasmBytes }));
    return info;
  }

  async createContract(wasmHash, salt) {
    const op = Operation.createCustomContract({
      address: new Address(this.keypair.publicKey()),
      wasmHash,
      salt,
    });
    const info = await this.submit(op);
    const created = scValToNative(info.returnValue);
    return { contractId: created, hash: info.txHash ?? info.hash };
  }
}
