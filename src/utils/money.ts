// Single pure decimal/fee/gas math module lives in poolMath.mjs (plain ESM,
// directly importable by node:test and by src/signer without compilation).
// money.ts keeps the typed import surface used by TypeScript services.
export {
  SCALE,
  parseDecimalToBigInt,
  bigintToDecimalString,
  meetsExpected,
  isBelow,
  feeAmount,
  platformFeeTierBps,
  tieredFeeAmount,
  gasReserveFor,
  sweepGasReserveFor,
  poolSweepGasReserveFor,
  DEFAULT_POOL_NETWORK_FEES,
  defaultPoolNetworkFee,
  poolNetworkFeeFor,
  canAffordWithGas,
  spendableAfterGas,
} from './poolMath.mjs';
